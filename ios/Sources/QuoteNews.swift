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
        return String(text.prefix(900))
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

    var digestSources: [TickerStory] {
        guard let stories, !stories.isEmpty else { return [] }
        let recent = stories.filter { Date.now.timeIntervalSince($0.date) < 60 * 60 * 48 }
        let pool = recent.isEmpty ? Array(stories.prefix(6)) : recent
        let tagged = pool.filter(\.tagged)
        return Array((tagged.isEmpty ? pool : tagged).prefix(3))
    }

    static func threshold(instrument: String?) -> Double {
        instrument == nil || instrument == "EQUITY" ? 0.04 : 0.02
    }

    func load(name: String) async {
        let key = symbol + "|" + name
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
        let found = await TickerNews.stories(symbol: symbol, name: name)
        guard !Task.isCancelled else { return }
        let now = Date.now
        Self.loaded[key] = (now, found)
        stories = found
        Task.detached(priority: .utility) {
            DiskCache.save(namespace: "quote-news", key: key, value: found, at: now)
        }
    }

    private var cacheKey: String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let day = calendar.dateComponents([.year, .month, .day], from: .now)
        return "\(symbol)|\(day.year!)-\(day.month!)-\(day.day!)"
    }

    func restore() {
        guard phase == .idle, let saved = (UserDefaults.standard.dictionary(forKey: "moveBriefs") as? [String: String])?[cacheKey] else { return }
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
            let sources = Array(pool.filter(\.tagged).prefix(2))
            var excerpts: [(TickerStory, String)] = []
            await withTaskGroup(of: (TickerStory, String)?.self) { group in
                for story in sources { group.addTask { await TickerNews.excerpt(story, core: core).map { (story, $0) } } }
                for await found in group { if let found { excerpts.append(found) } }
            }
            guard !Task.isCancelled else { return }
            let headlines = pool.prefix(10).map { "- [\($0.date.formatted(.relative(presentation: .named))), \($0.publisher)] \($0.title)" }
            let direction = move >= 0 ? "up" : "down"
            let percent = abs(move).formatted(.percent.precision(.fractionLength(1)))
            let base = "\(name) (\(symbol)) is \(direction) \(percent) today, trading at \(price).\n\nRecent headlines, newest first:\n\(headlines.joined(separator: "\n"))"
            let prompts = excerpts.isEmpty ? [base] : [base + "\n\nArticle excerpts:\n" + excerpts.map { "[\($0.0.publisher)] \($0.0.title)\n\($0.1)" }.joined(separator: "\n\n"), base]
            phase = .writing
            for prompt in prompts {
                let instructions = """
                You write a concise daily stock digest (like Robinhood Cortex) explaining why a stock or market asset moved today and which stories today may have caused it, using ONLY the supplied headlines and excerpts. \
                Write 2 to 4 short, clear sentences in plain prose. Lead with the move and the primary catalyst, naming the specific stories or publishers behind it. \
                If today's news does not clearly explain the move, say so plainly and summarize the most relevant context from today's stories without guessing. \
                Never invent figures, events, or analyst calls. No preamble, markdown, bullet markers, or investment advice.
                """
                do {
                    if AIRouter.deepSeekEnabled(.moveExplanations), ChatGPTAccount.shared.ready,
                       let text = try? await ChatGPTResponses.text(instructions: instructions, prompt: prompt, onPartial: { text in
                           if !Task.isCancelled { self.brief = text }
                       }), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        brief = text
                    } else {
                        try Task.checkCancellation()
                        brief = try await AIRouter.generate(.moveExplanations, instructions: instructions, prompt: prompt, temperature: 0.2, maxTokens: 220) { text in
                            if !Task.isCancelled { self.brief = text }
                        }
                    }
                    guard !Task.isCancelled else { return }
                    brief = brief.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !brief.isEmpty else { continue }
                    phase = .done
                    let today = key.drop { $0 != "|" }
                    var saved = (UserDefaults.standard.dictionary(forKey: "moveBriefs") as? [String: String] ?? [:]).filter { $0.key.hasSuffix(today) }
                    saved[key] = brief
                    UserDefaults.standard.set(saved, forKey: "moveBriefs")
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

/// Single daily stock digest (independent of chart range) explaining today's move and the stories behind it.
struct StockDigestCard: View {
    let name: String
    let move: Double?
    let price: String?
    var model: QuoteNewsModel
    @State private var reading: Story?

    private var hasNews: Bool { !(model.stories ?? []).isEmpty }

    var body: some View {
        Group {
            if QuoteNewsModel.intelligence && (model.phase != .idle || hasNews) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(Color.wireAccent)
                            .accessibilityHidden(true)
                        Text(model.phase == .reading ? "Reading today's stories…" : "Digest")
                            .font(.footnote.weight(.bold))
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
                        Text("Summarizing why \(model.symbol) moved today…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }

                    let sources = model.digestSources
                    if !sources.isEmpty, model.phase == .done || !model.brief.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(sources) { story in
                                    Button { reading = story.readerStory } label: {
                                        HStack(spacing: 5) {
                                            Text(story.publisher)
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(.secondary)
                                            Text("·")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                            Text(story.title)
                                                .font(.caption2)
                                                .foregroundStyle(.primary)
                                                .lineLimit(1)
                                        }
                                        .frame(maxWidth: 220, alignment: .leading)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(Color.primary.opacity(0.05), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .glassEffect(.regular, in: .rect(cornerRadius: 18))
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.phase)
        .task(id: "\(hasNews)|\(move != nil)|\(price != nil)") {
            model.restore()
            guard hasNews, let move, let price, model.phase == .idle else { return }
            model.explain(name: name, move: move, price: price)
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
}

struct QuoteNewsSection: View {
    let name: String
    let instrument: String?
    let move: Double?
    let price: String?
    @State private var model: QuoteNewsModel
    @State private var reading: Story?
    @State private var expanded = false

    init(symbol: String, name: String, instrument: String?, move: Double?, price: String?, model: QuoteNewsModel? = nil) {
        self.name = name
        self.instrument = instrument
        self.move = move
        self.price = price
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
                        ForEach(Array(stories.prefix(expanded ? 14 : 5).enumerated()), id: \.element.id) { index, story in
                            if index > 0 { Divider() }
                            row(story)
                        }
                    }
                    if stories.count > 5 {
                        Button(expanded ? "Show less" : "Show \(stories.count - 5) more") {
                            withAnimation(.easeOut(duration: 0.2)) { expanded.toggle() }
                        }
                        .font(.subheadline.weight(.semibold))
                        .tint(Color.wireAccent)
                    }
                }
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.stories?.count)
        .task(id: name) {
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
