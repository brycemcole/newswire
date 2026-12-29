import Charts
import Combine
import SwiftUI

struct Quote: Codable, Hashable, Identifiable {
    struct Extended: Codable, Hashable {
        let session: String
        let price: Double
        let change: Double
        let changePercent: Double
        let time: Date
    }

    let symbol: String
    let name: String
    let match: String?
    let currency: String
    let exchange: String
    let state: String
    let price: Double
    let change: Double
    let changePercent: Double
    let previousClose: Double
    let time: Date
    let extended: Extended?
    let points: [Double]
    let extendedPoints: [Double]
    let url: URL

    var id: String { symbol }
    var isLive: Bool { state != "closed" }

    var needles: [String] {
        let suffixes: Set<String> = ["inc", "inc.", "corp", "corp.", "corporation", "co", "co.", "company", "ltd", "ltd.", "plc", "holdings", "group", "limited", "sa", "ag", "nv"]
        let words = name.split(separator: " ").map(String.init)
        let core = words.prefix { !suffixes.contains($0.lowercased().trimmingCharacters(in: .punctuationCharacters)) || $0 == words.first }
        return [match, core.joined(separator: " "), symbol].compactMap { $0 }.filter { $0.count > 1 }
    }
}

extension NewswireAPI {
    struct QuoteEnvelope: Decodable { let quotes: [Quote] }

    func quotes(symbols: [String] = [], text: String? = nil) async throws -> [Quote] {
        var components = URLComponents(url: baseURL.appending(path: "v1/quotes"), resolvingAgainstBaseURL: false)
        var items: [URLQueryItem] = []
        if !symbols.isEmpty { items.append(URLQueryItem(name: "symbols", value: symbols.prefix(12).joined(separator: ","))) }
        if let text { items.append(URLQueryItem(name: "text", value: String(text.prefix(1500)))) }
        components?.queryItems = items
        guard let url = components?.url else { throw WireError.configuration }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
        return try Self.decoder().decode(QuoteEnvelope.self, from: data).quotes
    }
}

@Observable final class QuoteStore {
    static let shared = QuoteStore()

    /// Feed rows do not observe these dictionaries: a quote landing for one ticker must not redraw every visible row.
    /// They read `peekSymbols`/`peekQuotes` and refresh themselves from `updates`, which waits for scrolling to settle.
    /// Other screens still observe `quotes` and `resolved` through the tracked accessors below.
    @ObservationIgnored private var quoteBook: [String: Quote] = [:]
    @ObservationIgnored private var resolvedBook: [String: [String]] = [:]
    @ObservationIgnored let updates = PassthroughSubject<Set<String>, Never>()
    @ObservationIgnored private var pendingKeys: Set<String> = []

    var quotes: [String: Quote] {
        access(keyPath: \.quotes)
        return quoteBook
    }

    var resolved: [String: [String]] {
        access(keyPath: \.resolved)
        return resolvedBook
    }

    /// Story rows listen for symbol names and `#<story id>` keys; the batch is held back while the list is moving.
    func flushUpdates() {
        guard !pendingKeys.isEmpty, !Summarizer.shared.scrolling else { return }
        let keys = pendingKeys
        pendingKeys = []
        updates.send(keys)
    }

    private func publish(_ keys: Set<String>) {
        pendingKeys.formUnion(keys)
        flushUpdates()
    }
    private var fetchedAt: [String: Date] = [:]
    private var queued: Set<String> = []
    private var inFlight: Set<String> = []
    private var flushing: Task<Void, Never>?
    private var resolving: Set<String> = []

    private var api: NewswireAPI? {
        let store = FeedStore.shared
        guard let url = NewswireAPI.validatedURL(store.serverURL) else { return nil }
        return NewswireAPI(baseURL: url)
    }

    @ObservationIgnored private var scanned: [String: Int] = [:]
    @ObservationIgnored private var headlineSymbols: [String: [String]] = [:]

    /// The feed's own tickers, then symbols found in the story's text. Headline symbols appear only once Yahoo has
    /// confirmed them with a quote, so a stray capitalized word in parentheses never shows as a pill.
    func symbols(for story: Story) -> [String] {
        access(keyPath: \.quotes)
        access(keyPath: \.resolved)
        return peekSymbols(for: story)
    }

    func peekSymbols(for story: Story, limit: Int = 6) -> [String] {
        var seen = Set<String>()
        let confirmed = headline(story).filter { quoteBook[$0] != nil }
        return (story.tickers + (resolvedBook[story.id] ?? []) + confirmed).filter { seen.insert($0).inserted }.prefix(limit).map { $0 }
    }

    func peekQuotes(_ symbols: [String]) -> [String: Quote] {
        symbols.reduce(into: [:]) { $0[$1] = quoteBook[$1] }
    }

    /// Everything worth asking Yahoo about for a feed row: its tickers plus any symbol its headline or summary spells out.
    func candidates(for story: Story) -> [String] {
        var seen = Set<String>()
        return (story.tickers + (resolvedBook[story.id] ?? []) + headline(story)).filter { seen.insert($0).inserted }
    }

    private func headline(_ story: Story) -> [String] {
        if let known = headlineSymbols[story.id] { return known }
        let found = TickerScanner.symbols(in: "\(story.title)\n\(StoryHTML.plainText(story.summary))")
        headlineSymbols[story.id] = found
        return found
    }

    /// Runs when the article text arrives: explicit symbols in the text are kept only if they return a real quote, and
    /// stories the feed left untagged also get the server's company-name matching over the article's opening.
    func scan(_ story: Story, article: String) async {
        guard let api, !article.isEmpty, scanned[story.id] != article.count else { return }
        scanned[story.id] = article.count
        let text = "\(story.title)\n\(StoryHTML.plainText(story.summary))\n\(article)"
        let known = Set(peekSymbols(for: story, limit: 16))
        let explicit = TickerScanner.symbols(in: text).filter { !known.contains($0) }
        var found: [String] = []
        let capped = Array(explicit.prefix(24))
        let batches = stride(from: 0, to: capped.count, by: 12).map { Array(capped[$0..<min($0 + 12, capped.count)]) }
        async let explicitResults: [([String], [Quote])] = withTaskGroup(of: ([String], [Quote]?).self) { group in
            for batch in batches {
                group.addTask { (batch, try? await api.quotes(symbols: batch)) }
            }
            var collected: [([String], [Quote])] = []
            for await (batch, quotes) in group {
                if let quotes { collected.append((batch, quotes)) }
            }
            return collected
        }
        async let namedTask: [Quote]? = story.tickers.isEmpty ? (try? await api.quotes(text: String(text.prefix(1500)))) : nil
        for (batch, quotes) in await explicitResults {
            store(quotes)
            found += batch.filter { symbol in quotes.contains { $0.symbol == symbol } }
        }
        if let named = await namedTask {
            store(named)
            found += named.map(\.symbol)
        }
        guard !found.isEmpty else { return }
        var seen = Set<String>()
        setResolved(((resolvedBook[story.id] ?? []) + found).filter { seen.insert($0).inserted }, for: story.id)
    }

    func quotes(for story: Story) -> [Quote] {
        access(keyPath: \.quotes)
        access(keyPath: \.resolved)
        return peekSymbols(for: story, limit: 16).compactMap { quoteBook[$0] }
    }

    private func stale(_ symbol: String) -> Bool {
        guard let at = fetchedAt[symbol] else { return true }
        let limit: TimeInterval = quoteBook[symbol]?.isLive == false ? 600 : 30
        return Date.now.timeIntervalSince(at) > limit
    }

    func want(_ symbols: [String]) {
        let needed = symbols.filter { stale($0) && !inFlight.contains($0) }
        guard !needed.isEmpty else { return }
        queued.formUnion(needed)
        guard flushing == nil else { return }
        flushing = Task {
            try? await Task.sleep(for: .milliseconds(150))
            let all = Array(queued)
            queued.removeAll()
            flushing = nil
            await fetchBatches(all)
            if !queued.isEmpty { want(Array(queued)) }
        }
    }

    func load(_ story: Story) async {
        if !story.tickers.isEmpty || resolvedBook[story.id] != nil {
            await fetchBatches(candidates(for: story).filter { stale($0) })
            return
        }
        guard let api, !resolving.contains(story.id) else { return }
        resolving.insert(story.id)
        defer { resolving.remove(story.id) }
        let text = "\(story.title)\n\(StoryHTML.plainText(story.summary))"
        let headlineSymbols = headline(story).filter { stale($0) }
        async let headlineFetch: Void = fetchBatches(headlineSymbols)
        async let namedFetch: [Quote]? = try? await api.quotes(text: text)
        _ = await headlineFetch
        guard let found = await namedFetch else { return }
        store(found)
        setResolved(found.map(\.symbol), for: story.id)
    }

    func refresh(_ story: Story) async {
        let symbols = peekSymbols(for: story, limit: 16)
        guard symbols.contains(where: { quoteBook[$0]?.isLive ?? true }) else { return }
        await fetchBatches(symbols.filter { stale($0) })
    }

    private func fetchBatches(_ symbols: [String]) async {
        let unique = symbols.filter { !inFlight.contains($0) }
        guard !unique.isEmpty else { return }
        let batches = stride(from: 0, to: unique.count, by: 12).map { Array(unique[$0..<min($0 + 12, unique.count)]) }
        if batches.count == 1, let only = batches.first {
            await fetch(only)
            return
        }
        await withTaskGroup(of: Void.self) { group in
            for batch in batches {
                group.addTask { await self.fetch(batch) }
            }
        }
    }

    private func fetch(_ symbols: [String]) async {
        let fresh = symbols.filter { inFlight.insert($0).inserted }
        guard !fresh.isEmpty else { return }
        defer { inFlight.subtract(fresh) }
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["NEWSWIRE_TEST_QUOTES"] != nil {
            try? await Task.sleep(for: .milliseconds(150))
            store(fresh.map(Self.synthetic))
            return
        }
        #endif
        guard let api, let found = try? await api.quotes(symbols: fresh) else { return }
        store(found)
        for symbol in fresh where fetchedAt[symbol] == nil { fetchedAt[symbol] = .now }
    }

    func confirm(_ symbols: [String]) async throws -> [Quote] {
        let missing = symbols.filter { quoteBook[$0] == nil }
        if !missing.isEmpty {
            guard let api else { throw WireError.configuration }
            store(try await api.quotes(symbols: Array(missing.prefix(6))))
        }
        return symbols.compactMap { quoteBook[$0] }
    }

    #if DEBUG && targetEnvironment(simulator)
    private static func synthetic(_ symbol: String) -> Quote {
        let move = Double.random(in: -4...4)
        return Quote(symbol: symbol, name: symbol + " Corp", match: nil, currency: "USD", exchange: "NMS", state: "regular", price: 100 + move, change: move, changePercent: move, previousClose: 100, time: .now, extended: nil, points: (0..<40).map { _ in Double.random(in: 95...105) }, extendedPoints: [], url: URL(string: "https://example.com/\(symbol)")!)
    }

    func seedPreview(_ found: [Quote]) {
        store(found)
    }
    #endif

    private func setResolved(_ symbols: [String], for id: String) {
        guard resolvedBook[id] != symbols else { return }
        withMutation(keyPath: \.resolved) { resolvedBook[id] = symbols }
        publish(["#" + id])
    }

    private func store(_ found: [Quote]) {
        guard !found.isEmpty else { return }
        var changed: Set<String> = []
        withMutation(keyPath: \.quotes) {
            for quote in found {
                let previous = quoteBook[quote.symbol]
                let next = previous?.match != nil && quote.match == nil ? quote.keeping(match: previous?.match) : quote
                fetchedAt[quote.symbol] = .now
                if previous != next {
                    quoteBook[quote.symbol] = next
                    changed.insert(quote.symbol)
                }
            }
        }
        publish(changed)
    }
}

private extension Quote {
    func keeping(match: String?) -> Quote {
        Quote(symbol: symbol, name: name, match: match, currency: currency, exchange: exchange, state: state, price: price, change: change, changePercent: changePercent, previousClose: previousClose, time: time, extended: extended, points: points, extendedPoints: extendedPoints, url: url)
    }
}

/// Finds tickers that stories spell out in the standard formats: exchange-prefixed ("NASDAQ: MU", "NYSE:NU"),
/// cashtags ("$TSLA"), Reuters codes ("(MU.O)"), index symbols ("(^DJI)"), and parenthesized ticker lists ("Alphabet (GOOG, GOOGL)").
nonisolated enum TickerScanner {
    private static let ignored: Set<String> = ["CEO", "CFO", "COO", "CTO", "IPO", "GDP", "CPI", "PPI", "PCE", "ETF", "SEC", "FDA", "FTC", "DOJ", "FCC", "EPA", "IRS", "FED", "ECB", "BOJ", "IMF", "OPEC", "AI", "EU", "UK", "US", "USA", "UN", "EV", "EVS", "LLC", "LP", "PLC", "NYSE", "EPS", "YOY", "QOQ", "ESG", "API", "M&A", "TV", "PC", "OK", "AM", "PM", "ET", "PT", "EST", "EDT", "Q1", "Q2", "Q3", "Q4", "FY", "USD", "EUR", "GBP", "JPY", "CNY", "NATO", "WHO", "NFL", "NBA", "CNBC", "CNN", "BBC", "WSJ", "FT", "AP", "AFP", "EBITDA", "ARR", "IT", "HR", "R&D", "GPU", "CPU", "LNG", "OTC"]
    nonisolated(unsafe) private static let exchange = /\b(?:NYSE(?:\s?American|\s?Arca)?|NASDAQ|Nasdaq|AMEX|NYSEAMERICAN|NYSEARCA|OTCQX|OTCQB|OTC|TSX|TSXV|CBOE|BATS)\s*:\s*([A-Z]{1,5}(?:\.[A-Z])?)\b/
    nonisolated(unsafe) private static let cashtag = /(?:^|[\s(])\$([A-Z]{1,5})\b/
    nonisolated(unsafe) private static let reuters = /\(([A-Z]{1,5})\.(?:O|N|OQ|K|A|P)\)/
    nonisolated(unsafe) private static let caretIndex = /\(\s*(\^[A-Z]{2,6})\s*\)/
    nonisolated(unsafe) private static let parenthesizedList = /(?:[A-Z0-9][\w.&'’-]*|Inc\.?|Corp\.?|Co\.?|Ltd\.?|plc)\s+\(\s*((?:\^[A-Z]{2,6}|[A-Z]{1,5}(?:\.[A-Z])?)(?:\s*,\s*(?:\^[A-Z]{2,6}|[A-Z]{1,5}(?:\.[A-Z])?))*)\s*\)/

    static func symbols(in text: String) -> [String] {
        var found: [String] = []
        func add(_ symbol: Substring) {
            let value = String(symbol).trimmingCharacters(in: .whitespaces)
            guard value.count >= 2 || value.hasPrefix("^") else { return }
            if !ignored.contains(value), !found.contains(value) { found.append(value) }
        }
        for match in text.matches(of: exchange) { add(match.1) }
        for match in text.matches(of: cashtag) { add(match.1) }
        for match in text.matches(of: reuters) { add(match.1) }
        for match in text.matches(of: caretIndex) { add(match.1) }
        for match in text.matches(of: parenthesizedList) {
            for part in match.1.split(separator: ",") {
                add(part)
            }
        }
        return Array(found.prefix(16))
    }
}

enum QuoteFormat {
    static func color(_ change: Double) -> Color { change > 0 ? .green : change < 0 ? .red : .secondary }
    static func arrow(_ change: Double) -> String { change > 0 ? "▲" : change < 0 ? "▼" : "" }
    static func percent(_ value: Double) -> String {
        let magnitude = String(format: "%.2f", abs(value))
        let sign = magnitude == "0.00" ? "" : (value > 0 ? "+" : "−")
        return "\(sign)\(magnitude)%"
    }
    static func signed(_ value: Double) -> String { (value > 0 ? "+" : value < 0 ? "−" : "") + price(abs(value)) }
    static func price(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(value >= 1000 ? 0...2 : value < 1 ? 2...4 : 2...2)))
    }
    static func session(_ extended: Quote.Extended) -> String { extended.session == "pre" ? "Pre-market" : "After hours" }
    static func sessionSymbol(_ extended: Quote.Extended) -> String { extended.session == "pre" ? "sun.horizon.fill" : "moon.fill" }
}

struct QuotePill: View {
    let quote: Quote
    var showsPrice = true
    var glass = false

    var body: some View {
        HStack(spacing: 5) {
            Text(quote.symbol).fontWeight(.bold).foregroundStyle(.primary)
            if showsPrice {
                Text(QuoteFormat.price(quote.price)).foregroundStyle(.secondary)
                    .numericTextTransition(value: quote.price)
            }
            Text("\(QuoteFormat.arrow(quote.changePercent))\(QuoteFormat.percent(quote.changePercent).trimmingCharacters(in: CharacterSet(charactersIn: "+−")))")
                .foregroundStyle(QuoteFormat.color(quote.changePercent))
                .numericTextTransition(value: quote.changePercent)
            if let extended = quote.extended {
                Image(systemName: QuoteFormat.sessionSymbol(extended)).font(.system(size: 9)).foregroundStyle(.tertiary)
                Text(QuoteFormat.percent(extended.changePercent)).foregroundStyle(QuoteFormat.color(extended.changePercent))
                    .numericTextTransition(value: extended.changePercent)
            }
        }
        .font(.system(.footnote, design: .monospaced).weight(.semibold))
        .monospacedDigit()
        .lineLimit(1)
        .padding(.horizontal, 10).padding(.vertical, 6)
        .modifier(QuotePillBackground(glass: glass, change: quote.changePercent))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility)
    }

    private var accessibility: String {
        var label = "\(quote.name), \(QuoteFormat.price(quote.price)), \(QuoteFormat.percent(quote.changePercent))"
        if let extended = quote.extended { label += ", \(QuoteFormat.session(extended)) \(QuoteFormat.percent(extended.changePercent))" }
        return label
    }
}

private struct QuotePillBackground: ViewModifier {
    let glass: Bool
    let change: Double

    func body(content: Content) -> some View {
        if glass {
            content.glassEffect(.regular, in: .capsule)
        } else {
            content.background(QuoteFormat.color(change).opacity(0.12), in: .capsule)
        }
    }
}

struct QuoteStrip: View {
    let quotes: [Quote]
    @Binding var selected: Quote?
    var glass = false

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(quotes) { quote in
                    Button { selected = quote } label: { QuotePill(quote: quote, glass: glass) }
                        .buttonStyle(.plain)
                        .accessibilityHint("Shows quote details")
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }
}

enum QuoteInline {
    static func annotate(_ paragraphs: [String], quotes: [Quote]) -> [AttributedString] {
        let placements = plan(paragraphs, quotes: quotes)
        return paragraphs.enumerated().map { index, paragraph in
            annotate(paragraph, quotes: placements[index] ?? [])
        }
    }

    static func plan(_ paragraphs: [String], quotes: [Quote]) -> [Int: [Quote]] {
        var result: [Int: [Quote]] = [:]
        for quote in quotes {
            if let index = paragraphs.firstIndex(where: { paragraph in quote.needles.contains { range(of: $0, in: paragraph) != nil } }) {
                result[index, default: []].append(quote)
            }
        }
        return result
    }

    nonisolated static func range(of needle: String, in text: String) -> Range<String.Index>? {
        var start = text.startIndex
        while let found = text.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive], range: start..<text.endIndex) {
            let before = found.lowerBound == text.startIndex ? nil : text[text.index(before: found.lowerBound)]
            let after = found.upperBound == text.endIndex ? nil : text[found.upperBound]
            if !(before?.isLetter ?? false), !(after?.isLetter ?? false) { return found }
            start = found.upperBound
        }
        return nil
    }

    private nonisolated static func parenthesizedRange(of symbol: String, in text: String) -> Range<String.Index>? {
        var start = text.startIndex
        while let found = text.range(of: symbol, options: [.caseInsensitive], range: start..<text.endIndex) {
            let before = found.lowerBound == text.startIndex ? nil : text[text.index(before: found.lowerBound)]
            let after = found.upperBound == text.endIndex ? nil : text[found.upperBound]
            let validLeft = before == "(" || before == " " || before == ","
            let validRight = after == ")" || after == "," || after == " "
            if validLeft && validRight {
                // Confirm this occurrence is actually enclosed in parentheses.
                let prefix = text[..<found.lowerBound]
                if let openParen = prefix.lastIndex(of: "("),
                   !prefix[openParen...].contains(")"),
                   let closeParen = text[found.upperBound...].firstIndex(of: ")"),
                   !text[found.upperBound..<closeParen].contains("(") {
                    return found
                }
            }
            start = found.upperBound
        }
        return nil
    }

    static func annotate(_ base: AttributedString, quotes: [Quote]) -> AttributedString {
        var text = base
        for quote in quotes {
            let plain = String(text.characters)
            let changeText = "\(QuoteFormat.arrow(quote.changePercent))\(QuoteFormat.percent(abs(quote.changePercent)).trimmingCharacters(in: CharacterSet(charactersIn: "+")))"
            if let parenMatch = parenthesizedRange(of: quote.symbol, in: plain) {
                let offset = plain.distance(from: plain.startIndex, to: parenMatch.upperBound)
                let index = text.characters.index(text.startIndex, offsetBy: offset)
                var tag = AttributedString("\u{00A0}\(changeText)")
                tag.font = .system(.subheadline, design: .monospaced).weight(.semibold)
                tag.foregroundColor = QuoteFormat.color(quote.changePercent)
                text.insert(tag, at: index)
                continue
            }
            guard let found = quote.needles.lazy.compactMap({ range(of: $0, in: plain) }).first else { continue }
            var end = found.upperBound
            let rest = plain[end...]
            if let suffix = rest.firstMatch(of: /^,?\s(?:Inc|Corp|Co|Ltd|Plc|Corporation|Holdings)\.?/) { end = suffix.range.upperBound }
            let offset = plain.distance(from: plain.startIndex, to: end)
            let index = text.characters.index(text.startIndex, offsetBy: offset)
            var tag = AttributedString("\u{00A0}\(quote.symbol)\u{00A0}\(changeText)")
            tag.font = .system(.subheadline, design: .monospaced).weight(.semibold)
            tag.foregroundColor = QuoteFormat.color(quote.changePercent)
            text.insert(AttributedString(" "), at: index)
            text.insert(tag, at: text.characters.index(after: index))
        }
        return text
    }

    static func annotate(_ string: String, quotes: [Quote]) -> AttributedString {
        annotate(AttributedString(string), quotes: quotes)
    }
}
