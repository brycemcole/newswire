import BackgroundTasks
import Foundation
import Observation
import Security
import SwiftUI
import UIKit

@Observable final class FeedStore {
    static let shared = FeedStore()
    static let refreshTaskID = "com.brycecole.newswire.refresh"
    static let processingTaskID = "com.brycecole.newswire.process"

    var stories: [Story] = []
    private(set) var wirePartition = StoryRanking.WirePartition(top: [], wire: [], days: [])
    private(set) var yourStoryIDs: Set<String> = []
    var cursor: String?
    /// A first-page fetch is in flight.
    var loading = false
    /// An older page is in flight. Kept separate so a poll can never swallow an infinite-scroll request.
    var loadingOlder = false
    var error: String?
    var lastUpdated: Date?
    nonisolated static let defaultServerURL = "https://newswire-origin.brmkhe.com"
    nonisolated private static let legacyWorkersHost = "bryce-newswire.bryce-e19.workers.dev"

    nonisolated static func resolvedServerURL() -> String {
        let saved = UserDefaults.standard.string(forKey: "serverURL")?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let saved, !saved.isEmpty else { return defaultServerURL }
        if URL(string: saved)?.host()?.lowercased() == legacyWorkersHost {
            UserDefaults.standard.set(defaultServerURL, forKey: "serverURL")
            return defaultServerURL
        }
        return saved
    }

    var serverURL = FeedStore.resolvedServerURL()
    var category = ""
    var query = ""
    var filters: [WireFilter] = []
    var path = NavigationPath()
    var hasLoaded = false
    /// False until the on-disk cache has been read. The feed shows nothing, rather than a placeholder, until then.
    var restored = false
    /// Reported by the feed. New stories are only inserted while the list rests at the top, so rows the reader
    /// is looking at never move; anything that arrives while they are scrolled down waits in `pending`.
    @ObservationIgnored var atTop = true {
        didSet { if atTop && !oldValue { Task { await applyPending() } } }
    }
    @ObservationIgnored private var backgroundWork: Task<Void, Never>?
    @ObservationIgnored private var pending: [Story] = []
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var displayedKey = ""
    @ObservationIgnored private var restoring: Task<Void, Never>?
    /// How much of `stories` is persisted, and the cursor that continues after it. It only ever ends on a page
    /// boundary so a restored feed can keep loading older stories from exactly where the cache stops.
    @ObservationIgnored private var saved: (count: Int, cursor: String?) = (0, nil)

    private nonisolated struct PageSnapshot: Codable, Sendable {
        var stories: [Story]
        var cursor: String?
        var fetchedAt: Date?
        /// Top Today and "yours" as last ranked, so a restored feed draws without re-scoring every story.
        var top: [String]? = nil
        var yours: [String]? = nil
    }

    /// The unfiltered feed on its own, small enough to read on the main thread before the first frame.
    private nonisolated struct HomeSnapshot: Codable, Sendable {
        var key: String
        var page: PageSnapshot
    }

    private static var snapshots: [String: PageSnapshot] = [:]
    /// Caps that keep the cache file small enough to read in a few milliseconds.
    private static let maxSavedStories = 200
    private static let maxSnapshots = 12

    private var cacheKey: String { Self.key(serverURL: serverURL, category: category, query: query, filters: filters) }

    private static func key(serverURL: String, category: String = "", query: String = "", filters: [WireFilter] = []) -> String {
        "feed|\(serverURL)|\(category)|\(query)" + filters.map { "|" + $0.id }.joined()
    }

    init() {
        AttestKeychain.removeLegacyReaderToken()
        #if DEBUG && targetEnvironment(simulator)
        let environment = ProcessInfo.processInfo.environment
        if let url = environment["NEWSWIRE_TEST_URL"],
           NewswireAPI.validatedURL(url) != nil {
            serverURL = url
            UserDefaults.standard.set(url, forKey: "serverURL")
        }
        if let json = environment["NEWSWIRE_TEST_FEED"],
           let data = json.data(using: .utf8),
           let page = try? JSONDecoder().decode(PageSnapshot.self, from: data) {
            Self.snapshots[cacheKey] = page
        }
        #endif
        displayedKey = cacheKey
        restoreHome()
        restoring = Task { await restore() }
    }

    /// Puts the last home feed on screen synchronously, so launch never shows an empty feed while caches load.
    private func restoreHome() {
        guard cacheKey == Self.key(serverURL: serverURL),
              let data = try? Data(contentsOf: Self.homeFileURL()),
              let home = try? JSONDecoder().decode(HomeSnapshot.self, from: data),
              home.key == cacheKey, let top = home.page.top, !home.page.stories.isEmpty else { return }
        if Self.snapshots[cacheKey] == nil { Self.snapshots[cacheKey] = home.page }
        WireHeadlineRewriter.shared.loadNow()
        restoreCache()
        wirePartition = StoryRanking.restored(stories, topIDs: top)
        yourStoryIDs = Set(home.page.yours ?? [])
        restored = true
    }

    /// Resolves once the cached feed (and the summary cache its rows read) has been loaded off the main thread.
    func ready() async {
        await restoring?.value
    }

    private func restore() async {
        // Load summaries concurrently without blocking first paint of the wire feed.
        Task { await Summarizer.shared.load() }
        async let wireHeadlines: Void = WireHeadlineRewriter.shared.load()
        async let loaded = Self.readSnapshots()
        let snapshots = await loaded
        await wireHeadlines
        for (key, value) in snapshots where Self.snapshots[key] == nil { Self.snapshots[key] = value }
        restoreCache()
        await rebuildPartition()
        restored = true
    }

    func rebuildPartition(now: Date = .now) async {
        let current = generation
        let snapshot = stories
        let held = Set(PortfolioStore.shared.snapshot.positions.filter { $0.quantity != 0 }.map(\.symbol))
        let watched = Set(Watchlist.shared.symbols).union(held)
        let built = await StoryRanking.partitioned(snapshot, topLimit: 5, holdings: held, symbols: watched, now: now)
        guard generation == current, stories == snapshot else { return }
        wirePartition = built.partition
        yourStoryIDs = built.yourStoryIDs
        rememberRanking()
    }

    /// Keeps the saved Top Today in step with the screen (a new day, a changed watchlist) so the next launch matches it.
    private func rememberRanking() {
        guard query.isEmpty, var page = Self.snapshots[cacheKey] else { return }
        let ids = Set(page.stories.map(\.id))
        let top = wirePartition.top.map(\.id).filter(ids.contains)
        let yours = yourStoryIDs.filter(ids.contains).sorted()
        guard page.top != top || page.yours != yours else { return }
        page.top = top
        page.yours = yours
        Self.snapshots[cacheKey] = page
        Self.persist()
    }

    nonisolated private static func cacheFileURL() -> URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "newswire-pages.json")
    }

    nonisolated private static func homeFileURL() -> URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "newswire-home.json")
    }

    @concurrent nonisolated private static func readSnapshots() async -> [String: PageSnapshot] {
        guard let data = try? Data(contentsOf: cacheFileURL()),
              let decoded = try? JSONDecoder().decode([String: PageSnapshot].self, from: data) else { return [:] }
        return decoded
    }

    private var cachedSelection: PageSnapshot? {
        if let snapshot = Self.snapshots[cacheKey] { return snapshot }
        guard !category.isEmpty, query.isEmpty, filters.isEmpty,
              let all = Self.snapshots[Self.key(serverURL: serverURL)] else { return nil }
        return PageSnapshot(stories: all.stories.filter { $0.category == category }, cursor: nil, fetchedAt: nil)
    }

    private func restoreCache() {
        guard stories.isEmpty, let snapshot = cachedSelection else { return }
        stories = snapshot.stories
        cursor = snapshot.cursor
        saved = (snapshot.stories.count, snapshot.cursor)
        if let fetched = snapshot.fetchedAt {
            lastUpdated = fetched
            hasLoaded = true
        }
    }

    private func remember() {
        // Search results are transient; persisting them would grow the cache with every query typed.
        guard query.isEmpty else { return }
        if saved.count > Self.maxSavedStories { saved = (Self.maxSavedStories, nil) }
        let kept = Array(stories.prefix(saved.count))
        let keptIDs = Set(kept.map(\.id))
        Self.snapshots[cacheKey] = PageSnapshot(
            stories: kept, cursor: saved.cursor, fetchedAt: lastUpdated,
            top: wirePartition.top.map(\.id).filter(keptIDs.contains),
            yours: yourStoryIDs.filter(keptIDs.contains).sorted()
        )
        Self.persist()
        publishWidget()
    }

    /// The widget always mirrors the unfiltered feed, whatever category or filter is on screen.
    private func publishWidget() {
        guard let feed = Self.snapshots[Self.key(serverURL: serverURL)]?.stories else { return }
        NewsWidgetFeed.publish(feed)
    }

    func story(id: String) -> Story? {
        stories.first { $0.id == id } ?? Self.snapshots.values.lazy.compactMap { $0.stories.first { $0.id == id } }.first
    }

    @discardableResult private static func persist() -> Task<Void, Never> {
        let kept = snapshots.sorted { ($0.value.fetchedAt ?? .distantPast) > ($1.value.fetchedAt ?? .distantPast) }.prefix(maxSnapshots)
        snapshots = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
        let all = snapshots
        let homeKey = key(serverURL: resolvedServerURL())
        let home = all[homeKey].map { HomeSnapshot(key: homeKey, page: $0) }
        return Task.detached(priority: .utility) {
            let encoder = JSONEncoder()
            if let data = try? encoder.encode(all) { try? data.write(to: Self.cacheFileURL(), options: .atomic) }
            if let home, let data = try? encoder.encode(home) { try? data.write(to: Self.homeFileURL(), options: .atomic) }
        }
    }

    // MARK: Background work

    func refreshAfterBackgrounding() {
        guard backgroundWork == nil, configured else { return }
        let identifier = UIApplication.shared.beginBackgroundTask(withName: "Refresh stories") { [weak self] in
            Task { @MainActor in self?.backgroundWork?.cancel() }
        }
        guard identifier != .invalid else { return }
        backgroundWork = Task {
            defer {
                UIApplication.shared.endBackgroundTask(identifier)
                backgroundWork = nil
            }
            await ready()
            guard !Task.isCancelled, lastUpdated.map({ $0.timeIntervalSinceNow < -30 }) ?? true else { return }
            if await sync(.replace, quiet: true) { await Self.persist().value }
        }
    }

    static func scheduleRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskID)
        request.earliestBeginDate = .now.addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// Longer work (article text and on-device summaries for the top stories) runs while the phone is charging,
    /// so none of it competes with scrolling.
    static func scheduleProcessing() {
        let request = BGProcessingTaskRequest(identifier: processingTaskID)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = true
        request.earliestBeginDate = .now.addingTimeInterval(30 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// Must run before the app finishes launching. The handler is delivered on the main queue.
    static func registerProcessing() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: processingTaskID, using: .main) { task in
            nonisolated(unsafe) let task = task
            Task { @MainActor in await FeedStore.shared.process(task) }
        }
    }

    private func process(_ task: BGTask) async {
        Self.scheduleProcessing()
        let work = Task {
            await backgroundRefresh()
            guard !Task.isCancelled else { return }
            let top = Array(stories.prefix(40))
            async let headlines: Void = WireHeadlineRewriter.shared.prepare(top, limit: 30)
            async let summaries: Void = Summarizer.shared.prepare(top, summarize: true)
            async let thumbs: Void = ThumbnailLoader.shared.prefetch(thumbnailRequests(for: top))
            let quantSymbols = QuantStore.symbols
            async let quantAll: Void = {
                for sym in quantSymbols {
                    guard !Task.isCancelled else { return }
                    await QuantStore.shared.refresh(symbol: sym)
                }
            }()
            async let researchAll: Void = MarketResearchCache.warm(symbols: ["SPY", "QQQ"])
            async let quotesAll: Void = Self.warmPriorityQuotes(limit: 8)
            _ = await (headlines, summaries, thumbs, quantAll, researchAll, quotesAll)
        }
        task.expirationHandler = Self.canceller(work)
        await work.value
        task.setTaskCompleted(success: !work.isCancelled)
    }

    /// Built outside the main actor so the system can call it from any thread.
    nonisolated private static func canceller(_ work: Task<Void, Never>) -> @Sendable () -> Void {
        { work.cancel() }
    }

    /// Top held, watched, and index symbols to keep warm in the chart + summary cache.
    static func warmPriorityQuotes(limit: Int) async {
        let held = PortfolioStore.shared.snapshot.positions
            .filter { $0.option == nil && $0.quantity != 0 }
            .sorted { ($0.value ?? 0) > ($1.value ?? 0) }
            .map { $0.proxySymbol ?? $0.symbol.uppercased() }
        var ordered: [String] = []
        var seen = Set<String>()
        for sym in held + Watchlist.shared.symbols + ["SPY", "QQQ"] {
            let clean = sym.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased()
            guard !clean.isEmpty, seen.insert(clean).inserted else { continue }
            ordered.append(clean)
            if ordered.count >= limit { break }
        }
        await withTaskGroup(of: Void.self) { group in
            for sym in ordered {
                group.addTask {
                    guard !Task.isCancelled else { return }
                    await MarketClient.warmQuote(sym)
                }
            }
        }
    }

    /// Warms all secondary tabs and stores in parallel so switching tabs or opening screens renders instantly.
    static func warmAppData(quoteLimit: Int = 4) async {
        async let searchWarmup: Void = MarketSearchSheet.preloadOverview()
        async let sessionWarmup: Void = HomeSessionStore.shared.refresh()
        async let pulseWarmup: Void = PulseStore.shared.refresh()
        async let quantWarmup: Void = QuantStore.shared.refresh(symbol: QuantStore.shared.symbol)
        async let proactiveWarmup: Void = ProactiveAgentStore.shared.ensureLoaded()
        async let macroWarmup: Void = MacroStore.shared.refresh()
        async let researchWarmup: Void = MarketResearchCache.warm(symbols: ["SPY"])
        async let quotesWarmup: Void = warmPriorityQuotes(limit: quoteLimit)
        let snapshot = PortfolioStore.shared.snapshot
        async let portfolioWarmup: Void = {
            guard !snapshot.positions.isEmpty else { return }
            async let options: Void = HeldOptionQuotes.shared.refresh(snapshot.positions)
            await PortfolioPerformance.shared.refresh(snapshot)
            await options
        }()
        _ = await (searchWarmup, sessionWarmup, pulseWarmup, quantWarmup, proactiveWarmup, macroWarmup, researchWarmup, quotesWarmup, portfolioWarmup)
    }

    /// Called by background app refresh and by pushes. While the app is in the background the visible feed is
    /// re-ranked and replaced, so the reader opens to a fresh, settled list; while it is on screen, new stories
    /// are merged in without moving anything. Also warms markets, portfolio, quant, research, images, and article text.
    func backgroundRefresh() async {
        Self.scheduleRefresh()
        await ready()
        guard configured else { return }
        let active = UIApplication.shared.applicationState == .active
        async let secondary: Void = Self.warmAppData(quoteLimit: 4)
        await sync(active ? .merge : .replace, quiet: true)
        if !active && stories.count <= 100 { await loadOlder() }
        await Self.persist().value
        guard !Task.isCancelled else { _ = await secondary; return }
        let top = Array(stories.prefix(30))
        await WireHeadlineRewriter.shared.prepare(top, limit: 24)
        await ThumbnailLoader.shared.prefetch(thumbnailRequests(for: top))
        guard !Task.isCancelled else { _ = await secondary; return }
        // Only prefetch the top 5 stories so they open natively with zero wait; everything else opens directly in Safari.
        var leadSeen: Set<String> = []
        let lead = Array((wirePartition.top + Array(stories.prefix(5))).filter { leadSeen.insert($0.url.absoluteString).inserted }.prefix(5))
        await Summarizer.shared.prepare(lead, summarize: false)
        await ThumbnailLoader.shared.prefetch(thumbnailRequests(for: lead))
        publishWidget()
        _ = await secondary
    }

    /// Image sizes each story will be drawn at: a thumbnail always, plus the full-width size when its row shows a large image.
    private func thumbnailRequests(for stories: [Story]) -> [(URL, CGFloat)] {
        stories.flatMap { story -> [(URL, CGFloat)] in
            guard let url = Summarizer.shared.poster(for: story) else { return [] }
            let large = UserDefaults.standard.object(forKey: "largeStoryImage.\(story.id)") as? Bool ?? (story.priority == "breaking" || story.priority == "urgent")
            return large ? [(url, ThumbnailLoader.small), (url, ThumbnailLoader.large)] : [(url, ThumbnailLoader.small)]
        }
    }

    func resolveStory(storyID: String?, url: URL, title: String, source: String, publishedAt: Date) async -> Story {
        await ready()
        func find(_ list: [Story]) -> Story? { list.first { $0.id == storyID || $0.url == url } }
        let known = stories + pending + Self.snapshots.values.flatMap(\.stories)
        if let story = find(known) { return story }
        if configured, let baseURL = NewswireAPI.validatedURL(serverURL) {
            let api = NewswireAPI(baseURL: baseURL)
            if let page = try? await api.page(mode: .wire, limit: 100, category: "", query: title),
               let story = find(page.stories) { return story }
        }
        return Story(id: storyID ?? "external:\(url.absoluteString)", externalId: storyID ?? url.absoluteString, title: title, summary: "", body: "", source: source, url: url, publishedAt: publishedAt, receivedAt: .now, category: "markets", priority: "normal", tickers: [], tags: ["headlines", "markets"], agent: "market-feed", imageUrl: nil)
    }

    private func openResolved(_ story: Story) {
        if Summarizer.shared.hasNativeContent(for: story) {
            path = NavigationPath([story])
        } else {
            ReadState.shared.mark(story)
            InAppWeb.open(story.url)
        }
    }

    func open(storyID: String?, feed: FeedMode, fallback: URL?, fallbackTitle: String? = nil) async {
        guard (storyID != nil && !(storyID?.isEmpty ?? true)) || fallback != nil else { return }
        await ready()
        await Summarizer.shared.load()
        let matches: (Story) -> Bool = { story in
            if let storyID, !storyID.isEmpty, story.id == storyID { return true }
            if let fallback, story.url == fallback { return true }
            return false
        }
        let known = stories + pending + Self.snapshots.values.flatMap(\.stories)
        if let story = known.first(where: matches) {
            openResolved(story)
            return
        }
        if configured, let baseURL = NewswireAPI.validatedURL(serverURL),
           let page = try? await NewswireAPI(baseURL: baseURL).page(mode: feed, limit: 100, category: "", query: ""),
           let story = page.stories.first(where: matches) {
            openResolved(story)
            return
        }
        guard let fallback else { return }
        let title = (fallbackTitle?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? fallback.host() ?? "Market headline"
        let story = Story(id: storyID ?? "external:\(fallback.absoluteString)", externalId: storyID ?? fallback.absoluteString,
                          title: title, summary: "", body: "", source: fallback.host() ?? "News", url: fallback,
                          publishedAt: .now, receivedAt: .now, category: "markets", priority: "normal", tickers: [],
                          tags: ["headlines", "markets"], agent: "market-feed", imageUrl: nil)
        openResolved(story)
    }

    var configured: Bool { NewswireAPI.validatedURL(serverURL) != nil }

    func apply(_ filter: WireFilter) {
        if case .category(let value) = filter {
            selectCategory(value)
        } else {
            filters = filters.filter { $0.name != filter.name } + [filter]
        }
        path = NavigationPath()
    }

    func selectCategory(_ value: String) {
        guard category != value else { return }
        category = value
        reset()
    }

    /// Switches the displayed feed to the current mode, category, search and filters, showing its cached copy at once.
    func reset() {
        guard displayedKey != cacheKey else { return }
        displayedKey = cacheKey
        generation = UUID()
        let snapshot = cachedSelection
        stories = snapshot?.stories ?? []
        wirePartition = StoryRanking.WirePartition(top: [], wire: [], days: [])
        yourStoryIDs = []
        pending = []
        cursor = snapshot?.cursor
        saved = (stories.count, cursor)
        hasLoaded = snapshot?.fetchedAt != nil
        lastUpdated = snapshot?.fetchedAt
        error = nil
        loading = false
        loadingOlder = false
        if !stories.isEmpty {
            Task { await rebuildPartition() }
        }
    }

    // MARK: Loading

    enum Sync { case replace, merge }

    /// Fetches the newest page.
    /// - `.replace` re-ranks and swaps the whole list: for pull to refresh, Retry, an empty feed, and background refresh.
    /// - `.merge` queues arrivals while reading and ranks them into the recent window once back at the top.
    /// `quiet` keeps automatic refreshes from flashing an error banner while cached stories are on screen.
    @discardableResult func sync(_ kind: Sync, quiet: Bool = false) async -> Bool {
        await ready()
        if kind == .replace && loading {
            // A pull should not be swallowed by a poll that happens to be in flight: wait for it. If that load just
            // succeeded, it already refreshed the feed; replacing again would reorder the list twice in a row.
            while loading {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
            }
            if let lastUpdated, lastUpdated.timeIntervalSinceNow > -5 { return true }
        }
        guard configured, !loading, let baseURL = NewswireAPI.validatedURL(serverURL) else { return false }
        let current = generation
        let replacing = kind == .replace || stories.isEmpty
        loading = true
        defer { if generation == current { loading = false } }
        do {
            let api = NewswireAPI(baseURL: baseURL)
            let includeDayTop = replacing && category.isEmpty && query.isEmpty && filters.isEmpty
            async let mainPage = first(api, limit: replacing ? 100 : 50)
            async let breakingPage: StoryPage? = includeDayTop
                ? (try? await api.feedPage(limit: 10, category: "", query: "", filters: [.priority("breaking")]))
                : nil
            async let urgentPage: StoryPage? = includeDayTop
                ? (try? await api.feedPage(limit: 15, category: "", query: "", filters: [.priority("urgent")]))
                : nil
            let page = try await mainPage
            let extra = ([await breakingPage, await urgentPage].compactMap { $0 }).flatMap(\.stories)
            try Task.checkCancellation()
            guard generation == current else { return false }
            if replacing {
                let cutoff = Date.now.addingTimeInterval(-24 * 3600)
                var seenIDs = Set(page.stories.map(\.id))
                let combined = page.stories + extra.filter { $0.publishedAt >= cutoff && seenIDs.insert($0.id).inserted }
                let ranked = await rank(combined, query: query)
                guard generation == current else { return false }
                let held = Set(PortfolioStore.shared.snapshot.positions.filter { $0.quantity != 0 }.map(\.symbol))
                let watched = Set(Watchlist.shared.symbols).union(held)
                let built = await StoryRanking.partitioned(ranked, topLimit: 5, holdings: held, symbols: watched)
                guard generation == current else { return false }
                stories = ranked
                wirePartition = built.partition
                yourStoryIDs = built.yourStoryIDs
                cursor = page.nextCursor
                pending = []
                saved = (ranked.count, page.nextCursor)
                error = nil
                lastUpdated = .now
                hasLoaded = true
                remember()
                return true
            }
            let known = Set(stories.map(\.id)).union(pending.map(\.id))
            let fresh = page.stories.filter { !known.contains($0.id) }
            error = nil
            lastUpdated = .now
            hasLoaded = true
            guard !fresh.isEmpty else {
                await applyPending()
                return true
            }
            let ranked = await rank(fresh, query: query)
            guard generation == current else { return false }
            pending = ranked + pending
            await applyPending()
            return true
        } catch {
            guard generation == current, !Task.isCancelled else { return false }
            if !quiet || stories.isEmpty { self.error = Self.message(for: error) }
            return false
        }
    }

    /// First page, retried once after a second for the errors a freshly resumed app typically hits.
    private func first(_ api: NewswireAPI, limit: Int) async throws -> StoryPage {
        do {
            return try await api.feedPage(limit: limit, category: category, query: query, filters: filters)
        } catch let error as URLError where [.networkConnectionLost, .timedOut, .cannotConnectToHost, .notConnectedToInternet].contains(error.code) {
            try await Task.sleep(for: .seconds(1))
            return try await api.feedPage(limit: limit, category: category, query: query, filters: filters)
        }
    }

    private func applyPending() async {
        guard atTop, !pending.isEmpty else { return }
        let current = generation
        let displayed = stories
        let known = Set(stories.map(\.id))
        let fresh = pending.filter { !known.contains($0.id) }
        guard !fresh.isEmpty else { return }
        let ranked = await rank(fresh + Array(displayed.prefix(Self.maxSavedStories)), query: query)
        guard generation == current, atTop, stories == displayed else { return }
        let merged = ranked + displayed.dropFirst(Self.maxSavedStories)
        let held = Set(PortfolioStore.shared.snapshot.positions.filter { $0.quantity != 0 }.map(\.symbol))
        let watched = Set(Watchlist.shared.symbols).union(held)
        let built = await StoryRanking.partitioned(merged, topLimit: 5, holdings: held, symbols: watched)
        guard generation == current, atTop, stories == displayed else { return }
        let applied = known.union(fresh.map(\.id))
        pending.removeAll { applied.contains($0.id) }
        let animation: Animation = UIAccessibility.isReduceMotionEnabled ? .easeOut(duration: 0.15) : .smooth(duration: 0.3)
        withAnimation(animation) {
            stories = merged
            wirePartition = built.partition
            yourStoryIDs = built.yourStoryIDs
        }
        saved.count += fresh.count
        remember()
    }

    /// Appends the next page. Rows are added without animation so the list never re-lays out mid-fling.
    func loadOlder() async {
        await ready()
        guard configured, !loadingOlder, let cursor, let baseURL = NewswireAPI.validatedURL(serverURL) else { return }
        let current = generation
        loadingOlder = true
        defer { if generation == current { loadingOlder = false } }
        guard let page = try? await NewswireAPI(baseURL: baseURL).feedPage(cursor: cursor, category: category, query: query, filters: filters),
              generation == current, self.cursor == cursor else { return }
        let ranked = await rank(page.stories, query: query)
        guard generation == current, self.cursor == cursor else { return }
        let before = stories.count
        let ids = Set(stories.map(\.id))
        let nextStories = stories + ranked.filter { !ids.contains($0.id) }
        let held = Set(PortfolioStore.shared.snapshot.positions.filter { $0.quantity != 0 }.map(\.symbol))
        let watched = Set(Watchlist.shared.symbols).union(held)
        let built = await StoryRanking.partitioned(nextStories, topLimit: 5, holdings: held, symbols: watched)
        guard generation == current, self.cursor == cursor else { return }
        stories = nextStories
        wirePartition = built.partition
        yourStoryIDs = built.yourStoryIDs
        self.cursor = page.nextCursor
        if saved.count == before && stories.count <= Self.maxSavedStories { saved = (stories.count, page.nextCursor) }
        remember()
        await applyPending()
    }

    /// The row whose appearance starts loading the next page, about fifteen rows before the end.
    var olderTriggerID: String? {
        guard cursor != nil else { return nil }
        return stories.dropLast(15).last?.id ?? stories.first?.id
    }

    private func rank(_ page: [Story], query: String) async -> [Story] {
        guard query.isEmpty else { return page }
        let positions = PortfolioStore.shared.snapshot.positions.filter { $0.quantity != 0 }
        let holdings = Set(positions.map(\.symbol))
        let symbols = Set(Watchlist.shared.symbols).union(holdings)
        var names = QuoteStore.shared.quotes.mapValues(\.name)
        for position in positions where position.option == nil {
            if let name = position.name { names[position.symbol] = name }
        }
        return await StoryRanking.ranked(page, symbols: symbols, holdings: holdings, companyNames: names)
    }

    private static func message(for error: Error) -> String {
        if let network = error as? URLError, [.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotConnectToHost].contains(network.code) {
            return "Offline or unreachable. Loaded stories remain available; pull to retry."
        }
        return error.localizedDescription
    }

    func brain(_ story: Story, action: String, body: [String: String] = [:]) async -> Story? {
        guard configured, let baseURL = NewswireAPI.validatedURL(serverURL) else { return nil }
        guard let updated = try? await NewswireAPI(baseURL: baseURL).brain(story, action: action, body: body) else { return nil }
        if let index = stories.firstIndex(where: { $0.id == updated.id }) {
            stories[index] = updated
            await rebuildPartition()
            remember()
        }
        return updated
    }
}
