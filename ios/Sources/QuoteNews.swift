import Foundation
import FoundationModels
import SwiftUI

nonisolated struct TickerStory: Codable, Identifiable, Hashable, Sendable {
    let title: String
    let publisher: String
    let url: URL
    let date: Date
    let thumbnail: URL?
    let tagged: Bool

    var id: String { url.absoluteString }

    var readerStory: Story {
        Story(id: "ticker:\(id)", externalId: id, title: title, summary: "", body: "", source: publisher, url: url,
              publishedAt: date, receivedAt: .now, category: "markets", priority: "normal", tickers: [], tags: ["headlines", "markets"], agent: "ticker-news", imageUrl: thumbnail?.absoluteString)
    }
}

nonisolated enum TickerNews {
    private struct Envelope: Decodable {
        struct Item: Decodable {
            struct Thumbnail: Decodable {
                struct Size: Decodable { let url: String; let tag: String? }
                let resolutions: [Size]?
            }
            let title: String
            let publisher: String?
            let link: String
            let providerPublishTime: Double?
            let relatedTickers: [String]?
            let thumbnail: Thumbnail?
        }
        let news: [Item]?
    }

    static func core(_ name: String, symbol: String) -> String {
        let suffixes: Set<String> = ["inc", "corp", "corporation", "co", "company", "ltd", "plc", "holdings", "group", "limited", "sa", "ag", "nv", "usd", "the"]
        let months: Set<String> = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
        let words = name.split(separator: " ").map { $0.trimmingCharacters(in: .punctuationCharacters) }
        let kept = words.enumerated().prefix { index, word in
            index == 0 || !(suffixes.contains(word.lowercased()) || months.contains(word.lowercased()) || word.allSatisfy(\.isNumber))
        }.map(\.element)
        let joined = kept.joined(separator: " ")
        return joined.count > 1 ? joined : symbol
    }

    static func mentions(_ title: String, symbol: String, core: String) -> Bool {
        let base = symbol.split(separator: "-").first.map(String.init) ?? symbol
        return [core, base].contains { QuoteInline.range(of: $0, in: title) != nil }
    }

    @concurrent static func stories(symbol: String, name: String) async -> [TickerStory] {
        let core = core(name, symbol: symbol)
        async let tagged = yahoo(symbol: symbol, core: core)
        async let searched = google(symbol: symbol, core: core)
        let all = await tagged + searched
        var seen: Set<String> = []
        return all.sorted { $0.date > $1.date }.filter { story in
            let key = story.title.lowercased().filter { $0.isLetter || $0 == " " }.split(separator: " ").prefix(7).joined(separator: " ")
            return seen.insert(key).inserted
        }
        .prefix(14).map { $0 }
    }

    private static func yahoo(symbol: String, core: String) async -> [TickerStory] {
        var components = URLComponents(string: "https://query1.finance.yahoo.com/v1/finance/search")!
        components.queryItems = [
            URLQueryItem(name: "q", value: symbol), URLQueryItem(name: "quotesCount", value: "0"),
            URLQueryItem(name: "newsCount", value: "20"), URLQueryItem(name: "listsCount", value: "0"),
        ]
        guard let url = components.url, let (data, code) = try? await MarketClient.load(url), (200..<300).contains(code),
              let items = try? JSONDecoder().decode(Envelope.self, from: data).news else { return [] }
        return items.compactMap { item in
            let related = item.relatedTickers ?? []
            guard related.contains(symbol), mentions(item.title, symbol: symbol, core: core) || related == [symbol],
                  let link = URL(string: item.link), let time = item.providerPublishTime else { return nil }
            let sizes = item.thumbnail?.resolutions ?? []
            let thumbnail = (sizes.first { $0.tag == "140x140" } ?? sizes.first).flatMap { URL(string: $0.url) }
            return TickerStory(title: item.title, publisher: item.publisher ?? link.host() ?? "", url: link,
                               date: Date(timeIntervalSince1970: time), thumbnail: thumbnail, tagged: true)
        }
    }

    /// Headlines published within `days` of `date`, for naming the story behind a past price move.
    @concurrent static func around(symbol: String, name: String, date: Date, days: Int) async -> [TickerStory] {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .gmt
        formatter.dateFormat = "yyyy-MM-dd"
        let after = formatter.string(from: date.addingTimeInterval(-Double(days) * 86_400))
        let before = formatter.string(from: date.addingTimeInterval(Double(days + 1) * 86_400))
        return await google(symbol: symbol, core: core(name, symbol: symbol), window: "after:\(after) before:\(before)")
    }

    private static func google(symbol: String, core: String, window: String = "when:2d") async -> [TickerStory] {
        var components = URLComponents(string: "https://news.google.com/rss/search")!
        let equity = symbol.allSatisfy { $0.isLetter || $0 == "." }
        components.queryItems = [
            URLQueryItem(name: "q", value: "\"\(core)\"\(equity ? " (stock OR shares)" : "") \(window)"), URLQueryItem(name: "hl", value: "en-US"),
            URLQueryItem(name: "gl", value: "US"), URLQueryItem(name: "ceid", value: "US:en"),
        ]
        guard let url = components.url, let (data, code) = try? await MarketClient.load(url), (200..<300).contains(code) else { return [] }
        let parser = RSSItems()
        let xml = XMLParser(data: data)
        xml.delegate = parser
        xml.parse()
        return parser.items.prefix(25).compactMap { item in
            var title = item["title"] ?? ""
            let source = item["source"] ?? ""
            if !source.isEmpty, title.hasSuffix(" - \(source)") { title = String(title.dropLast(source.count + 3)) }
            guard mentions(title, symbol: symbol, core: core), let link = item["link"].flatMap(URL.init(string:)),
                  let date = item["pubDate"].flatMap(RSSItems.date) else { return nil }
            return TickerStory(title: title, publisher: source, url: link, date: date, thumbnail: nil, tagged: false)
        }
    }

    @concurrent static func excerpt(_ story: TickerStory, core: String) async -> String? {
        var request = URLRequest(url: story.url, timeoutInterval: 6)
        request.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", forHTTPHeaderField: "User-Agent")
        var paragraphs: [String] = []
        if let (data, response) = try? await URLSession.shared.data(for: request),
           (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) == true,
           let html = String(data: data.prefix(1_500_000), encoding: .utf8) {
            paragraphs = ArticleExtractor.extract(html: html, baseURL: story.url).paragraphs
        }
        var text = paragraphs.filter { !$0.hasPrefix("•") }.joined(separator: " ")
        if text.count < 200, let page = await Summarizer.extracted(story.url) {
            text = page.text.split(separator: "\n").filter { !$0.hasPrefix("•") }.joined(separator: " ")
        }
        guard text.count >= 200 else { return nil }
        return String(text.prefix(1500))
    }
}

nonisolated private final class RSSItems: NSObject, XMLParserDelegate {
    var items: [[String: String]] = []
    private var current: [String: String]?
    private var buffer = ""

    static func date(_ text: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return formatter.date(from: text)
    }

    func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String] = [:]) {
        if name == "item" { current = [:] }
        buffer = ""
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) { buffer += string }

    func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
        if name == "item", let current {
            items.append(current)
            self.current = nil
        } else if current != nil, ["title", "link", "pubDate", "source"].contains(name) {
            current?[name] = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
}

@Observable final class QuoteNewsModel {
    enum Phase { case idle, reading, writing, done, failed }

    let symbol: String
    private(set) var stories: [TickerStory]?
    private(set) var brief = ""
    private(set) var phase = Phase.idle
    private var generation: Task<Void, Never>?

    private static var loaded: [String: (at: Date, stories: [TickerStory])] = [:]
    private static var loadedAround: [String: (at: Date, stories: [TickerStory])] = [:]

    /// Older headlines gathered around the chart's large moves; kept apart from `stories` so the news list stays recent.
    private(set) var history: [TickerStory] = []

    func loadHistory(name: String, moves: [ChartCatalyst.Move], range: ChartRange) async {
        guard !moves.isEmpty else { history = []; return }
        let days = max(1, Int((ChartCatalyst.tolerance(for: range) / 86_400).rounded(.up)))
        var found: [TickerStory] = []
        await withTaskGroup(of: (String, [TickerStory]).self) { group in
            for move in moves {
                let midpoint = move.from.addingTimeInterval(move.to.timeIntervalSince(move.from) / 2)
                let key = "\(symbol)|\(name)|\(Int(midpoint.timeIntervalSince1970 / 86_400))|\(days)"
                if let cached = Self.loadedAround[key], Date.now.timeIntervalSince(cached.at) < 1800 {
                    found += cached.stories
                    continue
                }
                let symbol = symbol
                group.addTask { (key, await TickerNews.around(symbol: symbol, name: name, date: midpoint, days: days)) }
            }
            for await (key, stories) in group {
                Self.loadedAround[key] = (.now, stories)
                found += stories
            }
        }
        guard !Task.isCancelled else { return }
        history = found
    }

    init(symbol: String) {
        self.symbol = symbol
        if let hit = Self.loaded.first(where: { $0.key.hasPrefix(symbol + "|") }) {
            self.stories = hit.value.stories
        }
    }

    static var intelligence: Bool {
        AIRouter.isAvailable(.moveExplanations) || (AIRouter.deepSeekEnabled(.moveExplanations) && ChatGPTAccount.shared.ready)
    }

    private static let cacheStoreKey = "moveBriefs.v2"

    private static let lowSignalPublishers: Set<String> = [
        "marketbeat", "tipranks", "seeking alpha", "zacks", "the motley fool",
        "simply wall st", "gurufocus", "investorplace", "insider monkey", "defense world"
    ]

    private static let lowSignalTitleFragments = [
        "slideshow", "presentation", "earnings call transcript", "stocks to watch",
        "is it a buy", "should you buy", "here's why", "what's going on with"
    ]

    private static func signalRank(_ story: TickerStory) -> Int {
        let title = story.title.lowercased()
        let publisher = story.publisher.lowercased()
        if lowSignalTitleFragments.contains(where: { title.contains($0) }) { return 2 }
        if lowSignalPublishers.contains(where: { publisher.contains($0) }) { return 1 }
        return 0
    }

    private func prioritizedStories(from pool: [TickerStory]) -> [TickerStory] {
        pool.enumerated().sorted { lhs, rhs in
            let leftRank = Self.signalRank(lhs.element)
            let rightRank = Self.signalRank(rhs.element)
            if leftRank != rightRank { return leftRank < rightRank }
            if lhs.element.tagged != rhs.element.tagged { return lhs.element.tagged }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    static func threshold(instrument: String?) -> Double {
        instrument == nil || instrument == "EQUITY" ? 0.04 : 0.02
    }

    private static var inFlight: [String: Task<[TickerStory], Never>] = [:]

    func load(name: String) async {
        let key = symbol.uppercased()
        if let cached = Self.loaded[key], Date.now.timeIntervalSince(cached.at) < 300 { stories = cached.stories; return }
        if stories == nil {
            let disk = await Task.detached(priority: .utility) {
                DiskCache.load(namespace: "quote-news", key: key, as: [TickerStory].self)
            }.value
            if let disk, stories == nil {
                stories = disk.value
                Self.loaded[key] = (disk.fetchedAt, disk.value)
                if Date.now.timeIntervalSince(disk.fetchedAt) < 300 { return }
            }
        }
        let found: [TickerStory]
        if let existing = Self.inFlight[key] {
            found = await existing.value
        } else {
            let sym = symbol
            let task = Task { await TickerNews.stories(symbol: sym, name: name) }
            Self.inFlight[key] = task
            found = await task.value
            if Self.inFlight[key] == task { Self.inFlight[key] = nil }
        }
        guard !Task.isCancelled else { return }
        let now = Date.now
        Self.loaded[key] = (now, found)
        stories = found
        DiskCache.save(namespace: "quote-news", key: key, value: found, at: now)
    }

    private var cacheKey: String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let day = calendar.dateComponents([.year, .month, .day], from: .now)
        return "\(symbol)|\(day.year!)-\(day.month!)-\(day.day!)"
    }

    func restore() {
        #if DEBUG
        if CommandLine.arguments.contains("-digestPreview") {
            brief = "Needham cut its price target to $255 from $290 while keeping a Buy rating after MKS issued FY26 EPS guidance below consensus."
            phase = .done
            return
        }
        #endif
        guard phase == .idle, let saved = (UserDefaults.standard.dictionary(forKey: Self.cacheStoreKey) as? [String: String])?[cacheKey] else { return }
        brief = saved
        phase = .done
    }

    func explain(name: String, move: Double, price: String, force: Bool = false) {
        guard Self.intelligence, let stories, !stories.isEmpty else { return }
        guard force || phase == .idle else { return }
        generation?.cancel()
        brief = ""
        phase = .reading
        let symbol = symbol, key = cacheKey
        generation = Task {
            let core = TickerNews.core(name, symbol: symbol)
            let recent = stories.filter { Date.now.timeIntervalSince($0.date) < 60 * 60 * 48 }
            let pool = recent.isEmpty ? Array(stories.prefix(6)) : recent
            let ranked = prioritizedStories(from: pool)
            let filtered = ranked.filter { Self.signalRank($0) < 2 }
            let chosen = filtered.isEmpty ? ranked : filtered
            let sources = Array(chosen.prefix(3))
            var excerpts: [(TickerStory, String)] = []
            await withTaskGroup(of: (TickerStory, String)?.self) { group in
                for story in sources { group.addTask { await TickerNews.excerpt(story, core: core).map { (story, $0) } } }
                for await found in group { if let found { excerpts.append(found) } }
            }
            guard !Task.isCancelled else { return }
            let headlines = chosen.prefix(8).map { "- [\($0.date.formatted(.relative(presentation: .named))), \($0.publisher)] \($0.title)" }
            let direction = move >= 0 ? "up" : "down"
            let percent = abs(move).formatted(.percent.precision(.fractionLength(1)))
            let base = "Context (do not repeat): \(name) (\(symbol)) is \(direction) \(percent) today at \(price).\n\nRecent headlines:\n\(headlines.joined(separator: "\n"))"
            let prompts = excerpts.isEmpty ? [base] : [base + "\n\nArticle excerpts:\n" + excerpts.map { "[\($0.0.publisher)] \($0.0.title)\n\($0.1)" }.joined(separator: "\n\n"), base]
            phase = .writing
            for prompt in prompts {
                let instructions = """
                Write a 1 to 2 sentence stock digest (35 words max) stating the concrete catalyst behind today's move, using ONLY the supplied headlines and excerpts. \
                Do NOT repeat the company name, ticker, price, or today's percentage move — the reader is already on the quote page. \
                Do NOT name news aggregators or describe articles (never write "MarketBeat reported", "with related reporting from", or "Seeking Alpha published a slideshow"). State the underlying facts directly with specific figures when available (prior and new price targets, rating, guidance numbers, deal terms). \
                Ignore slideshows, opinion pieces, and generic recaps. If today's headlines contain no clear catalyst, reply with one short sentence saying no clear company-specific catalyst is driving the move. \
                Plain prose only. Never invent numbers or ratings. No preamble, markdown, bullets, or advice.
                """
                do {
                    if AIRouter.deepSeekEnabled(.moveExplanations), ChatGPTAccount.shared.ready,
                       let text = try? await ChatGPTResponses.text(instructions: instructions, prompt: prompt, onPartial: { text in
                           if !Task.isCancelled { self.brief = text }
                       }), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        brief = text
                    } else {
                        try Task.checkCancellation()
                        brief = try await AIRouter.generate(.moveExplanations, instructions: instructions, prompt: prompt, temperature: 0.2, maxTokens: 95) { text in
                            if !Task.isCancelled { self.brief = text }
                        }
                    }
                    guard !Task.isCancelled else { return }
                    brief = brief.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !brief.isEmpty else { continue }
                    phase = .done
                    let today = key.drop { $0 != "|" }
                    var saved = (UserDefaults.standard.dictionary(forKey: Self.cacheStoreKey) as? [String: String] ?? [:]).filter { $0.key.hasSuffix(today) }
                    saved[key] = brief
                    UserDefaults.standard.set(saved, forKey: Self.cacheStoreKey)
                    return
                } catch is CancellationError {
                    return
                } catch {
                    brief = ""
                }
            }
            phase = .failed
        }
    }
}

/// Single daily stock digest (independent of chart range) explaining today's move.
struct StockDigestCard: View {
    let name: String
    let move: Double?
    let price: String?
    var model: QuoteNewsModel

    private var hasNews: Bool { !(model.stories ?? []).isEmpty }

    private var visible: Bool {
        #if DEBUG
        if CommandLine.arguments.contains("-digestPreview") { return true }
        #endif
        return QuoteNewsModel.intelligence && (model.phase != .idle || hasNews)
    }

    var body: some View {
        Group {
            if visible {
                QuoteSection {
                    HStack(spacing: 6) {
                        Text((model.phase == .reading ? "Reading stories…" : "Digest").uppercased())
                            .font(.system(.caption, design: .monospaced).weight(.semibold))
                            .foregroundStyle(.secondary)
                        if model.phase == .reading || model.phase == .writing {
                            ProgressView().controlSize(.mini)
                        }
                        Spacer(minLength: 0)
                        if (model.phase == .done || model.phase == .failed), let move, let price {
                            Button { model.explain(name: name, move: move, price: price, force: true) } label: {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Refresh digest")
                        }
                    }

                    if model.phase == .failed {
                        Text("Couldn't build today's digest.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else if !model.brief.isEmpty {
                        Text(model.brief)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("Summarizing today's move…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.phase)
        .task(id: "\(hasNews)|\(move != nil)|\(price != nil)") {
            model.restore()
            guard hasNews, let move, let price, model.phase == .idle else { return }
            model.explain(name: name, move: move, price: price)
        }
    }
}

struct QuoteNewsSection: View {
    let name: String
    let instrument: String?
    let move: Double?
    let price: String?
    /// Shows only the first few headlines and hands "see all" to the caller.
    let preview: Int?
    let onShowAll: (() -> Void)?
    @State private var model: QuoteNewsModel
    @State private var reading: Story?

    init(symbol: String, name: String, instrument: String?, move: Double?, price: String?, model: QuoteNewsModel? = nil,
         preview: Int? = nil, onShowAll: (() -> Void)? = nil) {
        self.name = name
        self.instrument = instrument
        self.move = move
        self.price = price
        self.preview = preview
        self.onShowAll = onShowAll
        _model = State(initialValue: model ?? QuoteNewsModel(symbol: symbol))
    }

    var body: some View {
        VStack(spacing: 0) {
            if model.stories == nil {
                QuoteSection("News") {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Finding stories…").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            } else if let stories = model.stories, !stories.isEmpty {
                QuoteSection("News") {
                    VStack(spacing: 0) {
                        ForEach(Array(stories.prefix(preview ?? 14).enumerated()), id: \.element.id) { index, story in
                            if index > 0 { Divider() }
                            row(story)
                        }
                    }
                    if let preview, let onShowAll, stories.count > preview {
                        Button("All \(min(stories.count, 14)) stories", action: onShowAll)
                            .font(.subheadline.weight(.semibold))
                            .tint(Color.wireAccent)
                    }
                }
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.stories?.count)
        .task(id: model.symbol) {
            model.restore()
            await model.load(name: name)
        }
        .fullScreenCover(item: $reading) { story in
            NavigationStack {
                StoryDetail(story: story)
                    .navigationDestination(for: Story.self) { StoryDetail(story: $0) }
                    .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { reading = nil } } }
            }
            .environment(\.feedStore, FeedStore.shared)
        }
    }

    private func row(_ story: TickerStory) -> some View {
        Button { reading = story.readerStory } label: {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(story.title).font(.subheadline.weight(.semibold)).lineLimit(3).multilineTextAlignment(.leading)
                    Text("\(story.publisher) · \(story.date.formatted(.relative(presentation: .named)))")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                if let thumbnail = story.thumbnail {
                    ThumbnailImage(url: thumbnail, size: ThumbnailLoader.small)
                        .frame(width: 56, height: 56)
                        .clipShape(.rect(cornerRadius: 10))
                }
            }
            .padding(.vertical, 10)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}
