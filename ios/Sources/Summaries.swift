import Combine
import Foundation
import FoundationModels
import UIKit
import WebKit

nonisolated struct ArticlePage: Sendable {
    var text: String
    var image: URL?
    var video: URL?
    var title: String?
    var validated = false

    init(text: String, image: URL?, video: URL?, title: String? = nil) {
        self.text = text
        self.image = image
        self.video = video
        self.title = title
    }

    init(_ result: ArticleExtractor.Result) {
        self.init(text: result.text, image: result.image, video: result.video, title: result.title)
    }
}

@Observable final class Summarizer {
    static let shared = Summarizer()

    /// Bumped whenever a summary, image or article text lands. Only the story detail observes it.
    private(set) var revision = 0
    /// Emits the story URL whose results just changed, so a visible feed row can update itself without re-rendering the feed.
    @ObservationIgnored private var rowUpdates: [String: PassthroughSubject<Void, Never>] = [:]

    /// One subject per story, so a result only wakes the row that shows it.
    func updates(for key: String) -> PassthroughSubject<Void, Never> {
        if let subject = rowUpdates[key] { return subject }
        let subject = PassthroughSubject<Void, Never>()
        rowUpdates[key] = subject
        return subject
    }
    @ObservationIgnored private(set) var summaries: [String: String] = [:]
    @ObservationIgnored private(set) var glances: [String: [String]] = [:]
    @ObservationIgnored private(set) var briefs: [String: String] = [:]
    @ObservationIgnored private(set) var images: [String: URL] = [:]
    @ObservationIgnored private(set) var videos: [String: URL] = [:]
    @ObservationIgnored private(set) var texts: [String: String] = [:]
    @ObservationIgnored private var titles: [String: String] = [:]
    @ObservationIgnored private(set) var unextractable: Set<String> = []
    @ObservationIgnored private var validated: Set<String> = []
    @ObservationIgnored private var stamps: [String: Date] = [:]
    /// Set by the feed while the list is moving; results wait for it to settle before they change a row.
    @ObservationIgnored var scrolling = false {
        didSet {
            if !scrolling && oldValue {
                QuoteStore.shared.flushUpdates()
                WireHeadlineRewriter.shared.flushUpdates()
            }
        }
    }
    /// Stories on screen, most recently shown first, then the stories just below them.
    @ObservationIgnored private var onScreen: [Story] = []
    @ObservationIgnored private var ahead: [Story] = []
    @ObservationIgnored private var done: Set<String> = []
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var writing: Set<String> = []
    /// Digests and briefs written from a teaser that has since been replaced by the full article. They stay on
    /// screen until the rewrite lands, so nothing blanks out while the reader is looking at it.
    @ObservationIgnored private var staleDigests: Set<String> = []
    @ObservationIgnored private var staleBriefs: Set<String> = []
    /// Stories the model declined or failed to summarize this session, so the detail stops waiting for them.
    @ObservationIgnored private(set) var unsummarizable: Set<String> = []
    @ObservationIgnored private var running = false
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?
    /// Home-page preloading uses network extraction only; browser rendering is reserved for the open article.
    @ObservationIgnored private var preloadQueue: [Story] = []
    @ObservationIgnored private var preloadAttempted: Set<String> = []
    @ObservationIgnored private var preloadPending: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var preloadDomains: [String: Int] = [:]
    @ObservationIgnored private var preloadRunner: Task<Void, Never>?
    @ObservationIgnored private var preloadBurstCount = 0
    private static let preloadLimit = 6
    private static let preloadPerDomain = 2
    private static let preloadBurstLimit = 12
    nonisolated private static let pageInflight = PageInflight()

    private actor PageInflight {
        private var tasks: [String: Task<ArticlePage?, Never>] = [:]

        func run(_ key: String, _ work: @escaping @Sendable () async -> ArticlePage?) async -> ArticlePage? {
            if let existing = tasks[key] { return await existing.value }
            let task = Task { await work() }
            tasks[key] = task
            let result = await task.value
            tasks[key] = nil
            return result
        }
    }

    private nonisolated struct Cache: Codable, Sendable {
        var summaries: [String: String]
        var images: [String: URL]
        var articleText: [String: String]?
        var stamps: [String: Date]?
        var glances: [String: [String]]?
        var briefs: [String: String]?
        var videos: [String: URL]?
        var titles: [String: String]?
        var validated: Set<String>?
        var unextractable: Set<String>?
    }

    /// Entries older than this are dropped when the cache is read, so the file stays small and fast to load.
    private nonisolated static let retention: TimeInterval = 3 * 24 * 3600

    private init() {}

    nonisolated private static var cacheURL: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "newswire-pages-v6.json")
    }

    func load() async {
        if let loading { return await loading.value }
        let task = Task {
            guard let saved = await Self.read() else { return }
            for (key, value) in saved.summaries where summaries[key] == nil { summaries[key] = value }
            for (key, value) in saved.images where images[key] == nil { images[key] = value }
            for (key, value) in saved.articleText ?? [:] where texts[key] == nil && !ArticleQuality.needsSignIn(value) { texts[key] = value }
            for (key, value) in saved.glances ?? [:] where glances[key] == nil { glances[key] = value }
            for (key, value) in saved.briefs ?? [:] where briefs[key] == nil { briefs[key] = value }
            for (key, value) in saved.videos ?? [:] where videos[key] == nil { videos[key] = value }
            for (key, value) in saved.titles ?? [:] where titles[key] == nil { titles[key] = value }
            for (key, value) in saved.stamps ?? [:] where stamps[key] == nil { stamps[key] = value }
            validated.formUnion(saved.validated ?? [])
            unextractable.formUnion(saved.unextractable ?? [])
            revision += 1
        }
        loading = task
        await task.value
    }

    @concurrent nonisolated private static func read() async -> Cache? {
        guard let data = try? Data(contentsOf: cacheURL), var cache = try? JSONDecoder().decode(Cache.self, from: data) else { return nil }
        let now = Date.now
        var stamps = cache.stamps ?? [:]
        for key in Set(cache.summaries.keys).union(cache.images.keys).union((cache.articleText ?? [:]).keys) where stamps[key] == nil { stamps[key] = now }
        let expired = Set(stamps.filter { now.timeIntervalSince($0.value) > retention }.keys)
        for key in expired {
            cache.summaries[key] = nil
            cache.images[key] = nil
            cache.articleText?[key] = nil
            cache.glances?[key] = nil
            cache.briefs?[key] = nil
            cache.videos?[key] = nil
            cache.titles?[key] = nil
            stamps[key] = nil
            cache.validated?.remove(key)
            cache.unextractable?.remove(key)
        }
        cache.stamps = stamps
        return cache
    }

    @concurrent nonisolated private static func write(_ cache: Cache) async {
        try? JSONEncoder().encode(cache).write(to: cacheURL, options: .atomic)
    }

    var available: Bool { AIRouter.isAvailable(.articleSummaries) }

    /// The image to show for a story: the page's own share image (or video poster), which is far larger than the feed's thumbnail.
    func poster(for story: Story) -> URL? {
        let key = story.url.absoluteString
        if let video = videos[key] {
            return images[key] ?? ArticleExtractor.youtubeID(video).flatMap { URL(string: "https://i.ytimg.com/vi/\($0)/hqdefault.jpg") } ?? story.thumbnail
        }
        return images[key] ?? story.thumbnail
    }

    /// The story's headline, or the page's own share title for a story opened from a link that carried none.
    func headline(for story: Story) -> String {
        let title = story.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard title.isEmpty || title == story.url.host() else { return story.title }
        return titles[story.url.absoluteString].map { WireHeadline.clean($0, source: story.source) } ?? story.title
    }

    private func needsWork(_ story: Story) -> Bool {
        let key = story.url.absoluteString
        guard !story.isBrain, story.opensInReader, story.url.host() != "news.google.com", !done.contains(key), !inFlight.contains(key) else { return false }
        return texts[key] == nil || (available && glances[key] == nil) || (story.thumbnail == nil && images[key] == nil)
    }

    /// Called as rows appear. On-screen stories jump the queue; `ahead` stories (just below the screen) are prepared next.
    func request(_ story: Story, ahead upcoming: Bool = false) {
        guard needsWork(story) else { return }
        if upcoming {
            guard !onScreen.contains(where: { $0.url == story.url }) else { return }
            ahead.removeAll { $0.url == story.url }
            ahead.insert(story, at: 0)
            if ahead.count > 12 { ahead.removeLast(ahead.count - 12) }
        } else {
            ahead.removeAll { $0.url == story.url }
            onScreen.removeAll { $0.url == story.url }
            onScreen.insert(story, at: 0)
        }
        guard !running else { return }
        running = true
        Task { await drain() }
    }

    /// A row scrolled away before its turn: drop it so the queue follows the reader.
    func withdraw(_ story: Story) {
        onScreen.removeAll { $0.url == story.url }
    }

    private func nextBatch() -> [Story] {
        var batch: [Story] = []
        while batch.count < 3, !onScreen.isEmpty { batch.append(onScreen.removeFirst()) }
        while batch.count < 3, !ahead.isEmpty { batch.append(ahead.removeFirst()) }
        return batch.filter(needsWork)
    }

    /// Fetches pages three at a time (even while the list scrolls), applies them once scrolling settles, then writes digests.
    /// Hidden web views are left to the story detail and background processing.
    private func drain() async {
        await load()
        while !onScreen.isEmpty || !ahead.isEmpty {
            let batch = nextBatch()
            guard !batch.isEmpty else { continue }
            let keys = batch.map(\.url.absoluteString)
            inFlight.formUnion(keys)
            let urls = batch.map(\.url)
            let pages = await withTaskGroup(of: (Int, ArticlePage?).self) { group in
                for (index, url) in urls.enumerated() { group.addTask { (index, await Self.page(url, render: false)) } }
                var found = [ArticlePage?](repeating: nil, count: urls.count)
                for await (index, page) in group { found[index] = page }
                return found
            }
            await idle()
            for (story, page) in zip(batch, pages) {
                if let page { apply(page, for: story) }
            }
            for story in batch {
                await idle()
                await digest(story)
                done.insert(story.url.absoluteString)
            }
            inFlight.subtract(keys)
        }
        running = false
    }

    private func idle() async {
        while scrolling {
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
        }
    }

    private static let minNativeSummaryLength = 400

    /// True when this story already has readable native content ready (cached article text,
    /// offline saved text, non-reader body/tweet, or a substantial summary). `StoryDetail` shows the
    /// publisher's page for the rest until their text has been read from it.
    func hasNativeContent(for story: Story) -> Bool {
        guard story.opensInReader else { return true }
        let key = story.url.absoluteString
        if let text = texts[key], !text.isEmpty { return true }
        if !story.isBrain, let summary = story.feedSummary, summary.count >= Self.minNativeSummaryLength { return true }
        if let saved = SavedStories.shared.items.first(where: { $0.story.id == story.id })?.articleText, !saved.isEmpty { return true }
        return false
    }

    /// Warms article text for the top 5 stories without creating hidden browser pages while the app is in use.
    func preload(_ stories: [Story], prioritized: [Story] = []) {
        var seen: Set<String> = []
        let candidates = (prioritized + Array(stories.prefix(5))).filter { seen.insert($0.url.absoluteString).inserted }
        preloadQueue = Array(candidates.prefix(5)).filter(wantsPreload)
        preloadBurstCount = 0
        guard preloadRunner == nil, !preloadQueue.isEmpty else { return }
        preloadRunner = Task {
            await load()
            await runPreload()
            preloadRunner = nil
        }
    }

    /// A network preload already running for this story, so the reader can reuse its result.
    func pendingPreload(_ story: Story) -> Task<Void, Never>? { preloadPending[story.url.absoluteString] }

    private func wantsPreload(_ story: Story) -> Bool {
        let key = story.url.absoluteString
        return !story.isBrain && story.opensInReader
            && !preloadAttempted.contains(key) && !unextractable.contains(key)
            && preloadPending[key] == nil && needsArticle(story)
    }

    private nonisolated static func domain(_ url: URL) -> String {
        let parts = (url.host()?.lowercased() ?? "").split(separator: ".")
        return parts.suffix(parts.count > 2 && ["co", "com", "org", "net", "ac"].contains(parts[parts.count - 2]) ? 3 : 2).joined(separator: ".")
    }

    private func runPreload() async {
        while !Task.isCancelled {
            preloadQueue.removeAll { !wantsPreload($0) }
            if preloadQueue.isEmpty && preloadPending.isEmpty { return }
            let active = UIApplication.shared.applicationState == .active
            if active, !scrolling, preloadPending.count < Self.preloadLimit,
               let index = preloadQueue.firstIndex(where: { preloadDomains[Self.domain($0.url), default: 0] < Self.preloadPerDomain }) {
                startPreload(preloadQueue.remove(at: index))
                preloadBurstCount += 1
                if preloadBurstCount > Self.preloadBurstLimit {
                    try? await Task.sleep(for: .milliseconds(200))
                }
            } else {
                try? await Task.sleep(for: .milliseconds(150))
            }
        }
    }

    private func startPreload(_ story: Story) {
        let key = story.url.absoluteString
        let domain = Self.domain(story.url)
        preloadAttempted.insert(key)
        preloadDomains[domain, default: 0] += 1
        preloadPending[key] = Task {
            defer {
                preloadDomains[domain, default: 1] -= 1
                preloadPending[key] = nil
            }
            let page = await Self.page(story.url, render: false)
            await idle()
            guard !Task.isCancelled else { return }
            if let page, ArticleQuality.assess(page.text) != .invalid {
                apply(page, for: story)
            } else if texts[key] == nil {
                markUnextractable(story)
            }
        }
    }

    /// Fetches article text, images and digests for the top stories in parallel (up to 6 concurrent).
    /// Background refresh, push wakes and overnight processing call this so the feed opens with everything ready.
    func prepare(_ stories: [Story], summarize wantsSummaries: Bool) async {
        await load()
        let eligible = stories.enumerated().filter { !$0.element.isBrain && $0.element.opensInReader }
        let toFetch = eligible.filter { _, story in
            let key = story.url.absoluteString
            return (texts[key] == nil || (story.thumbnail == nil && images[key] == nil)) && !unextractable.contains(key)
        }
        await withTaskGroup(of: (Story, ArticlePage?).self) { group in
            var pending = toFetch.makeIterator()
            for _ in 0..<Self.preloadLimit {
                guard let next = pending.next() else { break }
                let story = next.element
                group.addTask { (story, await Self.page(story.url, render: false)) }
            }
            for await (story, page) in group {
                if let page, ArticleQuality.assess(page.text) != .invalid {
                    apply(page, for: story)
                } else if texts[story.url.absoluteString] == nil {
                    markUnextractable(story)
                }
                guard !Task.isCancelled, let next = pending.next() else { continue }
                let nextStory = next.element
                group.addTask { (nextStory, await Self.page(nextStory.url, render: false)) }
            }
        }
        if wantsSummaries {
            for (index, story) in eligible {
                guard !Task.isCancelled else { break }
                let key = story.url.absoluteString
                let needsDigest = available && glances[key] == nil
                if needsDigest, index < 3 {
                    async let d: Void = digest(story)
                    async let b: Void = brief(story)
                    _ = await (d, b)
                } else if needsDigest {
                    await digest(story)
                } else if index < 3 {
                    await brief(story)
                }
            }
        }
        await flush()
    }

    /// Prefetches a single notified story immediately and flushes to disk so tapping the alert opens instantly.
    func prefetchNotification(userInfo: [AnyHashable: Any]) async {
        guard let raw = userInfo["url"] as? String, let url = URL(string: raw),
              ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        let story = Story(id: userInfo["id"] as? String ?? url.absoluteString, externalId: url.absoluteString,
                          title: "", summary: "", body: "", source: "", url: url,
                          publishedAt: .now, receivedAt: .now, category: "markets", priority: "urgent",
                          tickers: [], tags: ["headlines"], agent: "push", imageUrl: nil)
        await prepare([story], summarize: false)
    }

    func markUnextractable(_ story: Story) {
        let key = story.url.absoluteString
        guard texts[key] == nil, unextractable.insert(key).inserted else { return }
        changed(key)
    }

    /// `reload` is the reader asking for a fresh copy: it replaces the text outright and rewrites the digest.
    private func apply(_ page: ArticlePage, for story: Story, reload: Bool = false) {
        let key = story.url.absoluteString
        var modified = false
        if ArticleQuality.assess(page.text) != .invalid, !validated.contains(key) || page.validated || reload {
            let current = texts[key]
            let readable = current.map { ArticleQuality.assess($0) == .usable } ?? false
            let replace: Bool
            if let current {
                if current == page.text {
                    replace = false
                } else if reload {
                    replace = true
                } else if readable {
                    // Text the reader may already be reading is only swapped for clearly more of the article.
                    replace = page.text.count >= current.count + max(600, current.count / 4)
                } else {
                    replace = (page.validated && !validated.contains(key)) || page.text.count >= current.count
                }
            } else {
                replace = true
            }
            if replace {
                if current != nil && (!readable || reload) {
                    if glances[key] != nil || summaries[key] != nil { staleDigests.insert(key) }
                    if briefs[key] != nil { staleBriefs.insert(key) }
                }
                unsummarizable.remove(key)
                unextractable.remove(key)
                texts[key] = page.text
                modified = true
            }
            if page.validated, validated.insert(key).inserted { modified = true }
        }
        if let title = page.title, titles[key] != title, ArticleQuality.assess(title) != .invalid { titles[key] = title; modified = true }
        if let video = page.video, videos[key] != video { videos[key] = video; modified = true }
        if images[key] == nil, let image = page.image {
            images[key] = image
            modified = true
            Task.detached(priority: .utility) { _ = await ThumbnailLoader.shared.image(image, size: ThumbnailLoader.large) }
        }
        if modified { changed(key) }
    }

    func applyPartial(_ page: ArticlePage, for story: Story) {
        apply(page, for: story, reload: false)
    }

    func remember(_ page: ArticlePage, for story: Story, reload: Bool = false) {
        apply(page, for: story, reload: reload)
        Task { await digest(story) }
    }

    func restoreOffline(_ text: String, for story: Story) {
        let key = story.url.absoluteString
        guard texts[key] == nil, !text.isEmpty else { return }
        texts[key] = text
        changed(key)
    }

    /// One model call gives both the feed's one-line summary and the detail's "At a glance" points.
    func digest(_ story: Story) async {
        let key = story.url.absoluteString
        guard available, glances[key] == nil || staleDigests.contains(key), !unsummarizable.contains(key), let article = texts[key], article.count >= 400,
              writing.insert("digest " + key).inserted else { return }
        defer { writing.remove("digest " + key) }
        let response = try? await AIRouter.generate(.articleSummaries, instructions: """
        You write quick briefings for a news wire reader. Use only facts stated in the article. Be specific: names, numbers, dates. No opinions, no preamble, no markdown.
        Reply in exactly this format and nothing else:
        SUMMARY: one plain factual sentence of at most 25 words saying what happened, without repeating the headline
        - who is involved and exactly what happened
        - the key numbers, dates or details
        - why it matters or what happens next
        Each point is under 20 words.
        """, prompt: "Headline: \(headline(for: story))\n\nArticle:\n\(article.prefix(AIRouter.inputLimit(for: .articleSummaries)))", temperature: 0.2, maxTokens: 220)
        guard texts[key] == article else { return }
        let lines = (response ?? "").split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        let summary = lines.first { $0.uppercased().hasPrefix("SUMMARY:") }.map { String($0.dropFirst(8)).trimmingCharacters(in: .whitespaces) } ?? ""
        let points = lines.filter { $0.hasPrefix("-") || $0.hasPrefix("•") || $0.hasPrefix("*") }
            .map { String($0.dropFirst()).trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "**", with: "") }
            .filter { $0.count > 3 }
        guard !summary.isEmpty || !points.isEmpty else {
            // A failed rewrite keeps the earlier digest rather than taking it away.
            if staleDigests.remove(key) == nil { unsummarizable.insert(key) }
            changed(key)
            return
        }
        staleDigests.remove(key)
        if !summary.isEmpty { summaries[key] = summary }
        if !points.isEmpty { glances[key] = Array(points.prefix(4)) }
        changed(key)
    }

    /// The longer explanation behind "More detail". Written when a story opens, and ahead of time for the top few stories.
    func brief(_ story: Story) async {
        let key = story.url.absoluteString
        guard available, briefs[key] == nil || staleBriefs.contains(key), let article = texts[key], article.count >= 800,
              writing.insert("brief " + key).inserted else { return }
        defer { writing.remove("brief " + key) }
        guard let response = try? await AIRouter.generate(.articleSummaries, instructions: "You explain news stories for a news wire reader in two short paragraphs, 90 to 140 words in total. First paragraph: what happened, with the key names and numbers. Second paragraph: the background and what it means or what happens next. Use only facts from the article. Plain prose, no markdown, no preamble.", prompt: "Headline: \(headline(for: story))\n\nArticle:\n\(article.prefix(AIRouter.inputLimit(for: .articleSummaries)))", temperature: 0.3, maxTokens: 280) else { return }
        guard texts[key] == article else { return }
        let text = response.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        staleBriefs.remove(key)
        briefs[key] = text
        changed(key)
    }

    private func changed(_ key: String) {
        stamps[key] = .now
        revision += 1
        rowUpdates[key]?.send()
        guard saving == nil else { return }
        saving = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            saving = nil
            await Self.write(snapshot)
        }
    }

    /// Writes immediately; used before the app is suspended at the end of background work.
    func flush() async {
        saving?.cancel()
        saving = nil
        await Self.write(snapshot)
    }

    private var snapshot: Cache {
        Cache(summaries: summaries, images: images, articleText: texts, stamps: stamps, glances: glances, briefs: briefs, videos: videos, titles: titles, validated: validated, unextractable: unextractable)
    }

    /// Sites whose raw HTML carries related stories and app data that the static extractor mistakes for the article.
    /// Their text only comes from the rendered page.
    nonisolated static func rendersFirst(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        return ["seekingalpha.com", "bloomberg.com", "news.google.com"].contains { host == $0 || host.hasSuffix("." + $0) }
    }

    func needsArticle(_ story: Story) -> Bool {
        let key = story.url.absoluteString
        guard let text = texts[key], ArticleQuality.assess(text) != .invalid else { return true }
        return !validated.contains(key)
    }

    nonisolated static func page(
        _ url: URL,
        render: Bool = false,
        force: Bool = false,
        onPartial: (@Sendable (ArticlePage) async -> Void)? = nil
    ) async -> ArticlePage? {
        let url = URL(string: url.absoluteString.replacingOccurrences(of: "&amp;", with: "&")) ?? url
        guard force || !BlockedHosts.contains(url) else { return nil }
        let load: @Sendable () async -> ArticlePage? = {
            let page = await ArticleLoader.load(render: render, rendersFirst: rendersFirst(url), fetch: { retry in
                await fetched(url, refresh: force || retry)
            }, rendered: {
                await RenderedPage.load(url, refresh: force)
            }, extracted: {
                await extracted(url)
            }, onPartial: onPartial)
            if let page, page.text.count < 600, BlockedHosts.isWall(page.text) {
                BlockedHosts.mark(url)
                return nil
            }
            return page
        }
        // Coalesce concurrent non-forced fetches for the same (url, render) across drain/preload/prepare/detail.
        guard !force, onPartial == nil else { return await load() }
        return await pageInflight.run("\(render ? "r" : "n")|\(url.absoluteString)", load)
    }

    @concurrent nonisolated static func extracted(_ url: URL) async -> ArticlePage? {
        guard let base = NewswireAPI.validatedURL(FeedStore.resolvedServerURL()),
              let article = try? await NewswireAPI(baseURL: base).extract(url), !article.paragraphs.isEmpty else { return nil }
        let image = article.image.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
        return ArticlePage(text: ArticleExtractor.clean(article.paragraphs, minimum: 30).joined(separator: "\n"), image: image, video: nil)
    }

    @concurrent nonisolated private static func fetched(_ url: URL, refresh: Bool) async -> ArticleExtractor.Result? {
        var request = URLRequest(url: url, cachePolicy: refresh ? .reloadIgnoringLocalCacheData : .useProtocolCachePolicy, timeoutInterval: 5)
        request.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) == true,
              let html = String(data: data.prefix(3_000_000), encoding: .utf8) ?? String(data: data.prefix(3_000_000), encoding: .isoLatin1) else { return nil }
        return rendersFirst(url) ? ArticleExtractor.extract(html: html, baseURL: url) : await ArticleExtractor.article(html: html, baseURL: url)
    }
}

@MainActor enum RenderedPage {
    /// The page once its HTML has been parsed, or nothing while it is still loading, asking for a captcha or asking
    /// the reader to sign in. The Times sends the text first and decides on the last a few seconds later.
    private static let source = """
    (() => {
      if (document.readyState === 'loading') return null;
      if (document.querySelector('#px-captcha, [id^="px-captcha"], iframe[src*="captcha-delivery"]') || /are you a robot|verify you are human|access to this page has been denied/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 600))) return null;
      const has = (name) => document.querySelector(`[id^="${name}"], [data-testid^="${name}"]`);
      if (has('gateway-content') || has('optimistic-truncator') || (has('vi-gateway-container') && (document.readyState !== 'complete' || performance.now() < 4000))) return null;
      const video = [...document.querySelectorAll('article video, main video')].map((v) => v.currentSrc || v.src || v.querySelector('source')?.src || '').find((src) => src && !src.startsWith('blob:'));
      return { html: document.documentElement.outerHTML, video: video || '' };
    })()
    """

    static let browserName = "Version/26.0 Mobile/15E148 Safari/604.1"

    static func isRedirect(_ url: URL) -> Bool {
        ["news.google.com", "consent.google.com"].contains(url.host()?.lowercased() ?? "")
    }

    /// Reads the article on a web view, again whenever the page has changed.
    final class Reader {
        private(set) var best: ArticlePage?
        private var html = ""
        private var text = ""

        /// True once the article has come out the same twice. Ads and tickers keep a page changing for as long as it
        /// is open; the article settles long before that.
        func read(_ view: WKWebView, at url: URL) async -> Bool {
            guard let found = try? await view.evaluateJavaScript(source) as? [String: String], let current = found["html"] else { return false }
            let previous = text
            if current != html {
                html = current
                var page = ArticlePage(await ArticleExtractor.article(html: html, baseURL: url))
                page.video = page.video ?? ArticleExtractor.playable(found["video"] ?? "", relativeTo: url)
                text = page.text
                if ArticleQuality.assess(text) != .invalid, text.count >= best?.text.count ?? 0 { best = page }
            }
            return text == previous && ArticleQuality.assess(text) == .usable
        }
    }

    static func load(_ url: URL, refresh: Bool = false) async -> ArticlePage? {
        let configuration = WKWebViewConfiguration()
        if refresh { configuration.websiteDataStore = .nonPersistent() }
        configuration.applicationNameForUserAgent = browserName
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        let blockRules = #"[{"trigger":{"url-filter":".*","resource-type":["image","media","font","style-sheet"]},"action":{"type":"block"}}]"#
        if let ruleList = try? await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "newswire-reader-block", encodedContentRuleList: blockRules) {
            configuration.userContentController.add(ruleList)
        }
        let view = WKWebView(frame: CGRect(x: -2000, y: 0, width: 390, height: 844), configuration: configuration)
        view.alpha = 0.01
        view.isUserInteractionEnabled = false
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        window?.addSubview(view)
        defer { view.stopLoading(); view.removeFromSuperview() }
        view.load(URLRequest(url: url, cachePolicy: refresh ? .reloadIgnoringLocalCacheData : .useProtocolCachePolicy, timeoutInterval: 8))
        let reader = Reader()
        var resolvedURL: URL?
        var serverResult: ArticlePage?
        var serverTask: Task<Void, Never>?
        defer { serverTask?.cancel() }
        for _ in 0..<32 {
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return nil }
            if Summarizer.shared.scrolling { continue }
            let currentURL = view.url ?? url
            if isRedirect(currentURL) { continue }
            if currentURL.absoluteString != url.absoluteString, resolvedURL == nil {
                resolvedURL = currentURL
                // Kick off server-side extraction immediately on redirect instead of waiting for polling to finish.
                serverTask = Task {
                    let found = await Summarizer.extracted(currentURL)
                    await MainActor.run { serverResult = found }
                }
            }
            let settled = await reader.read(view, at: currentURL)
            guard !Task.isCancelled else { return nil }
            if settled { break }
            if let defuddled = serverResult, ArticleQuality.assess(defuddled.text) == .usable {
                return ArticlePage(text: defuddled.text, image: defuddled.image ?? reader.best?.image, video: reader.best?.video, title: reader.best?.title)
            }
        }
        if let serverTask, ArticleQuality.assess(reader.best?.text ?? "") != .usable {
            await serverTask.value
            if let defuddled = serverResult, defuddled.text.count > (reader.best?.text.count ?? 0) {
                return ArticlePage(text: defuddled.text, image: defuddled.image ?? reader.best?.image, video: reader.best?.video, title: reader.best?.title)
            }
        }
        return reader.best
    }
}

#if DEBUG
extension Summarizer {
    func seedPreview(key: String, text: String, glance: [String], brief: String?) {
        texts[key] = text
        glances[key] = glance
        briefs[key] = brief
        revision += 1
    }
}
#endif
