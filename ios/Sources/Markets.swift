import Charts
import SwiftUI

nonisolated enum ChartRange: String, CaseIterable, Identifiable, Sendable {
    case day = "1D", week = "5D", month = "1M", threeMonths = "3M", sixMonths = "6M", ytd = "YTD", year = "1Y", fiveYears = "5Y", max = "MAX"

    var id: String { rawValue }

    var query: (range: String, interval: String, prePost: Bool) {
        switch self {
        case .day: ("1d", "2m", true)
        case .week: ("5d", "15m", true)
        case .month: ("1mo", "60m", false)
        case .threeMonths: ("3mo", "1d", false)
        case .sixMonths: ("6mo", "1d", false)
        case .ytd: ("ytd", "1d", false)
        case .year: ("1y", "1d", false)
        case .fiveYears: ("5y", "1wk", false)
        case .max: ("max", "1mo", false)
        }
    }

    var intraday: Bool { self == .day || self == .week || self == .month }

    var caption: String {
        switch self {
        case .day: "Today"
        case .week: "Past week"
        case .month: "Past month"
        case .threeMonths: "Past 3 months"
        case .sixMonths: "Past 6 months"
        case .ytd: "Year to date"
        case .year: "Past year"
        case .fiveYears: "Past 5 years"
        case .max: "All time"
        }
    }
}

/// London, Tel Aviv and Johannesburg quote many shares in the minor unit (pence, agorot, cents); prices are shown in the major unit.
nonisolated enum MinorCurrency {
    static func major(_ code: String?) -> (code: String, divisor: Double) {
        switch code {
        case "GBp", "GBX": ("GBP", 100)
        case "ILA": ("ILS", 100)
        case "ZAc", "ZAC": ("ZAR", 100)
        case let code?: (code, 1)
        case nil: ("USD", 1)
        }
    }
}

nonisolated struct PricePoint: Identifiable, Hashable, Sendable {
    let id: Int
    let date: Date
    let open: Double?
    let close: Double
    let extended: Bool
    let run: Int
}

nonisolated struct HistoryPoint: Hashable, Sendable {
    let date: Date
    let close: Double
    let adjusted: Double

    static func parse(_ result: YValue) -> [HistoryPoint] {
        let stamps = result["timestamp"]?.array ?? []
        let closes = result["indicators"]?["quote"]?.array.first?["close"]?.array ?? []
        let adjusted = result["indicators"]?["adjclose"]?.array.first?["adjclose"]?.array ?? []
        let divisor = MinorCurrency.major(result["meta"]?["currency"]?.text).divisor
        return stamps.indices.compactMap { index in
            guard let stamp = stamps[index].raw, index < closes.count, let close = closes[index].raw, close > 0 else { return nil }
            let adjustedClose = index < adjusted.count ? adjusted[index].raw ?? close : close
            return HistoryPoint(date: Date(timeIntervalSince1970: stamp), close: close / divisor, adjusted: adjustedClose / divisor)
        }
    }
}

nonisolated struct MarketSession: Sendable {
    let start: Date
    let end: Date
    func contains(_ date: Date) -> Bool { start <= date && date < end }
}

nonisolated struct MarketChart: Sendable {
    let symbol: String
    let name: String
    let exchange: String
    let currency: String
    let instrument: String
    var price: Double
    let previousClose: Double?
    var dayHigh: Double?
    var dayLow: Double?
    let volume: Double?
    let yearHigh: Double?
    let yearLow: Double?
    let decimals: Int
    var divisor: Double = 1
    let timeZone: TimeZone
    var points: [PricePoint]
    var slots: Int
    let pre: MarketSession?
    let regular: MarketSession?
    let post: MarketSession?
    var events: [ChartCatalyst] = []
    var overnightTrade: MarketTick?

    var high: Double? { points.map(\.close).max() }
    var low: Double? { points.map(\.close).min() }
    var open: Double? { points.first { !$0.extended }?.open ?? points.first?.open }

    func currentOvernightTrade(now: Date = .now) -> MarketTick? {
        guard let trade = overnightTrade, trade.symbol == symbol, trade.price.isFinite, trade.price > 0,
              let last = points.last, trade.date > last.date, trade.date <= now,
              now.timeIntervalSince(trade.date) < 8 * 3600 else { return nil }
        return trade
    }

    var extendedQuote: (label: String, price: Double)? {
        if let trade = currentOvernightTrade() {
            return ("Overnight", trade.price)
        }
        guard let last = points.last, last.extended else { return nil }
        if let pre, pre.contains(last.date) { return ("Pre-market", last.close) }
        if let post, last.date >= post.start { return ("After hours", last.close) }
        // Yahoo rolls currentTradingPeriod to the next session once the day ends, so `post` no longer
        // contains the bars it just returned. A trailing extended bar after the last regular bar is still after hours.
        if let regular = points.last(where: { !$0.extended }), last.date > regular.date { return ("After hours", last.close) }
        return nil
    }

    var awaitingOpen: Bool {
        guard let pre, let last = points.last, last.extended, pre.contains(last.date) else { return false }
        return !points.contains { !$0.extended && $0.date >= pre.start }
    }

    func applying(_ raw: MarketTick, interval: TimeInterval = 120) -> MarketChart? {
        let tick = MarketTick(symbol: raw.symbol, price: raw.price / divisor, date: raw.date)
        guard tick.price > 0, let last = points.last, tick.date >= last.date, tick.date.timeIntervalSince(last.date) < 1800 else { return nil }
        let extended = pre?.contains(tick.date) == true || post?.contains(tick.date) == true
        var next = self
        if !extended {
            next.price = tick.price
            next.dayHigh = max(dayHigh ?? tick.price, tick.price)
            next.dayLow = min(dayLow ?? tick.price, tick.price)
        }
        let bucket = (tick.date.timeIntervalSince1970 / interval).rounded(.down)
        if (last.date.timeIntervalSince1970 / interval).rounded(.down) == bucket {
            next.points[points.count - 1] = PricePoint(id: last.id, date: last.date, open: last.open, close: tick.price, extended: last.extended, run: last.run)
        } else {
            next.points.append(PricePoint(id: points.count, date: Date(timeIntervalSince1970: bucket * interval), open: tick.price, close: tick.price,
                                          extended: extended, run: last.run + (last.extended == extended ? 0 : 1)))
            next.slots = max(slots, next.points.count)
        }
        return next
    }

    func includingRecentActivity(from live: MarketChart, now: Date = .now) -> MarketChart {
        guard symbol == live.symbol, currency == live.currency, let last = points.last,
              let latest = live.points.last, latest.close.isFinite, latest.close > 0,
              latest.date <= now, now.timeIntervalSince(latest.date) < 1800 else { return self }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let additions = live.points.filter {
            $0.date > last.date && $0.date <= latest.date && calendar.isDate($0.date, inSameDayAs: latest.date)
                && $0.close.isFinite && $0.close > 0
        }
        guard !additions.isEmpty else { return self }
        var next = self
        let stride = max(1, Int(ceil(Double(additions.count) / 8)))
        let sampled = additions.enumerated().filter { $0.offset % stride == 0 || $0.offset == additions.count - 1 }.map(\.element)
        for point in sampled {
            let previous = next.points.last!
            next.points.append(PricePoint(id: next.points.count, date: point.date, open: point.open, close: point.close,
                                          extended: point.extended, run: previous.run + (previous.extended == point.extended ? 0 : 1)))
        }
        next.slots = max(next.slots, next.points.count)
        return next
    }

    var status: String {
        let now = Date()
        if let regular, regular.contains(now) { return "Market open" }
        if let pre, pre.contains(now) { return "Pre-market" }
        if let post, post.contains(now) { return "After hours" }
        return "Market closed"
    }
}

nonisolated struct MarketTick: Sendable {
    let symbol: String
    let price: Double
    let date: Date

    init(symbol: String, price: Double, date: Date) {
        self.symbol = symbol
        self.price = price
        self.date = date
    }

    init?(_ data: Data) {
        var symbol: String?, price: Double?, millis: Int64?
        let bytes = [UInt8](data)
        var index = 0
        func varint() -> UInt64? {
            var result: UInt64 = 0, shift: UInt64 = 0
            while index < bytes.count, shift < 64 {
                let byte = bytes[index]
                index += 1
                result |= UInt64(byte & 0x7f) << shift
                if byte < 0x80 { return result }
                shift += 7
            }
            return nil
        }
        while index < bytes.count {
            guard let key = varint() else { return nil }
            switch (key >> 3, key & 7) {
            case (_, 0):
                guard let value = varint() else { return nil }
                if key >> 3 == 3 { millis = Int64(bitPattern: value >> 1) ^ -Int64(bitPattern: value & 1) }
            case (_, 1):
                index += 8
            case (let field, 2):
                guard let length = varint().map(Int.init), index + length <= bytes.count else { return nil }
                if field == 1 { symbol = String(decoding: bytes[index..<index + length], as: UTF8.self) }
                index += length
            case (let field, 5):
                guard index + 4 <= bytes.count else { return nil }
                let bits = bytes[index..<index + 4].reversed().reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
                if field == 2 { price = Double(Float(bitPattern: bits)) }
                index += 4
            default:
                return nil
            }
        }
        guard let symbol, let price, let millis else { return nil }
        self.symbol = symbol
        self.price = price
        date = Date(timeIntervalSince1970: Double(millis) / 1000)
    }
}

nonisolated enum MarketStream {
    private struct Envelope: Decodable { let message: String }

    static func ticks(_ symbol: String) -> AsyncThrowingStream<MarketTick, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let socket = URLSession.shared.webSocketTask(with: URL(string: "wss://streamer.finance.yahoo.com/?version=2")!)
            let reader = Task {
                do {
                    socket.resume()
                    let subscribe = try JSONEncoder().encode(["subscribe": [symbol]])
                    try await socket.send(.string(String(decoding: subscribe, as: UTF8.self)))
                    while true {
                        guard case .string(let text) = try await socket.receive(),
                              let envelope = try? JSONDecoder().decode(Envelope.self, from: Data(text.utf8)),
                              let data = Data(base64Encoded: envelope.message),
                              let tick = MarketTick(data), tick.symbol == symbol else { continue }
                        continuation.yield(tick)
                    }
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                reader.cancel()
                socket.cancel(with: .goingAway, reason: nil)
            }
        }
    }
}

nonisolated struct TickerMatch: Identifiable, Hashable, Sendable, Decodable {
    let symbol: String
    let shortname: String?
    let longname: String?
    let quoteType: String?
    let exchDisp: String?

    var id: String { symbol }
    var title: String { longname ?? shortname ?? symbol }
    var kind: String {
        switch quoteType {
        case "FUTURE": "Future"
        case "ETF": "ETF"
        case "CRYPTOCURRENCY": "Crypto"
        case "INDEX": "Index"
        case "CURRENCY": "Currency"
        case "MUTUALFUND": "Fund"
        default: "Stock"
        }
    }
}

extension TickerMatch {
    private static let suffixCountries: [String: String] = [
        "T": "🇯🇵 Japan", "AS": "🇳🇱 Netherlands", "L": "🇬🇧 UK", "IL": "🇬🇧 UK", "DE": "🇩🇪 Germany", "F": "🇩🇪 Germany", "PA": "🇫🇷 France",
        "MI": "🇮🇹 Italy", "MC": "🇪🇸 Spain", "SW": "🇨🇭 Switzerland", "ST": "🇸🇪 Sweden", "CO": "🇩🇰 Denmark", "HE": "🇫🇮 Finland",
        "OL": "🇳🇴 Norway", "BR": "🇧🇪 Belgium", "LS": "🇵🇹 Portugal", "VI": "🇦🇹 Austria", "IR": "🇮🇪 Ireland", "WA": "🇵🇱 Poland",
        "HK": "🇭🇰 Hong Kong", "SS": "🇨🇳 China", "SZ": "🇨🇳 China", "TW": "🇹🇼 Taiwan", "TWO": "🇹🇼 Taiwan", "KS": "🇰🇷 South Korea",
        "KQ": "🇰🇷 South Korea", "SI": "🇸🇬 Singapore", "AX": "🇦🇺 Australia", "NZ": "🇳🇿 New Zealand", "NS": "🇮🇳 India", "BO": "🇮🇳 India",
        "TO": "🇨🇦 Canada", "V": "🇨🇦 Canada", "CN": "🇨🇦 Canada", "SA": "🇧🇷 Brazil", "MX": "🇲🇽 Mexico", "BA": "🇦🇷 Argentina",
        "JO": "🇿🇦 South Africa", "TA": "🇮🇱 Israel", "IS": "🇹🇷 Turkey", "BK": "🇹🇭 Thailand", "JK": "🇮🇩 Indonesia", "KL": "🇲🇾 Malaysia",
    ]

    /// Country of the listing, from the Yahoo symbol suffix (7203.T is Japan, ASML.AS is the Netherlands); bare tickers are US.
    var country: String {
        guard quoteType == "EQUITY" || quoteType == "ETF" || quoteType == "INDEX" || quoteType == nil else { return "" }
        guard let dot = symbol.lastIndex(of: "."), symbol[symbol.startIndex..<dot].count > 0 else {
            return symbol.hasPrefix("^") ? "" : "🇺🇸 US"
        }
        return Self.suffixCountries[String(symbol[symbol.index(after: dot)...]).uppercased()] ?? ""
    }

    /// "Netherlands · Amsterdam" style label for a listing.
    var marketLabel: String {
        [country, exchDisp ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

extension TickerMatch {
    nonisolated struct Group: Sendable {
        let first: TickerMatch
        var others: [TickerMatch]
    }

    /// One row per company, so Toyota shows TM with 7203.T beside it instead of a list crowded by US listings.
    static func grouped(_ matches: [TickerMatch]) -> [Group] {
        var groups: [Group] = []
        var index: [String: Int] = [:]
        for match in matches {
            let key = companyKey(match.title)
            if !key.isEmpty, match.quoteType == "EQUITY" || match.quoteType == "ETF", let position = index[key] {
                groups[position].others.append(match)
            } else {
                if !key.isEmpty { index[key] = groups.count }
                groups.append(Group(first: match, others: []))
            }
        }
        return groups
    }

    static func companyKey(_ name: String) -> String {
        let filler: Set<String> = ["inc", "corp", "corporation", "co", "ltd", "plc", "sa", "ag", "nv", "se", "the", "company", "limited", "holdings", "group", "adr", "spa", "asa", "ab", "kk"]
        return name.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { !filler.contains($0) }.prefix(2).joined(separator: " ")
    }
}

nonisolated enum MarketError: LocalizedError {
    case notFound(String), status(Int)

    var errorDescription: String? {
        switch self {
        case .notFound(let symbol): "No market data for \(symbol)."
        case .status(let code): "Market data unavailable (\(code))."
        }
    }
}

nonisolated enum YValue: Decodable, Sendable {
    case number(Double), string(String), bool(Bool), object([String: YValue]), array([YValue]), null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([YValue].self) { self = .array(value) }
        else { self = .object(try container.decode([String: YValue].self)) }
    }

    subscript(key: String) -> YValue? {
        if case .object(let object) = self { object[key] } else { nil }
    }

    var array: [YValue] {
        if case .array(let array) = self { array } else { [] }
    }

    var raw: Double? {
        switch self {
        case .number(let value): value
        case .object(let object): object["raw"]?.raw
        default: nil
        }
    }

    var text: String? {
        switch self {
        case .string(let value): value.isEmpty ? nil : value
        case .number(let value): value.formatted()
        case .object(let object): object["fmt"]?.text
        default: nil
        }
    }

    var date: Date? {
        guard let raw, raw > 0 else { return nil }
        return Date(timeIntervalSince1970: raw)
    }
}

nonisolated struct QuoteSummary: Sendable {
    let root: YValue

    func value(_ module: String, _ key: String) -> YValue? { root[module]?[key] }
    func text(_ module: String, _ key: String) -> String? { value(module, key)?.text }
    func raw(_ module: String, _ key: String) -> Double? { value(module, key)?.raw }
    func day(_ module: String, _ key: String) -> String? {
        value(module, key)?.date?.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: TimeZone(identifier: "UTC")!))
    }
}

actor YahooAuth {
    static let shared = YahooAuth()
    private var crumb: String?
    private var inFlight: Task<String, Error>?

    func crumb(refresh: Bool) async throws -> String {
        if let crumb, !refresh { return crumb }
        if let inFlight { return try await inFlight.value }
        let task = Task<String, Error> {
            _ = try? await MarketClient.load(URL(string: "https://fc.yahoo.com")!)
            let (data, code) = try await MarketClient.load(URL(string: "https://query2.finance.yahoo.com/v1/test/getcrumb")!)
            guard (200..<300).contains(code), let text = String(data: data, encoding: .utf8), !text.isEmpty, !text.contains("<") else {
                throw MarketError.status(code)
            }
            return text
        }
        inFlight = task
        defer { inFlight = nil }
        let text = try await task.value
        crumb = text
        return text
    }
}

private actor MarketInflight<Value: Sendable> {
    private var tasks: [String: Task<Value, Error>] = [:]

    func run(_ key: String, _ work: @escaping @Sendable () async throws -> Value) async throws -> Value {
        if let existing = tasks[key] { return try await existing.value }
        let task = Task { try await work() }
        tasks[key] = task
        defer { tasks[key] = nil }
        return try await task.value
    }
}

nonisolated enum MarketClient {
    private struct ChartEnvelope: Decodable {
        struct Chart: Decodable { let result: [Result]? }
        struct Result: Decodable { let meta: Meta; let timestamp: [Double]?; let indicators: Indicators; let events: YValue? }
        struct Indicators: Decodable { let quote: [Bars] }
        struct Bars: Decodable { let open: [Double?]?; let close: [Double?]? }
        struct Period: Decodable { let start: Double; let end: Double }
        struct Current: Decodable { let pre: Period?; let regular: Period?; let post: Period? }
        struct Periods: Decodable {
            var pre: [Period] = [], regular: [Period] = [], post: [Period] = []
            init(from decoder: Decoder) throws {
                let container = try decoder.singleValueContainer()
                if let split = try? container.decode([String: [[Period]]].self) {
                    pre = split["pre"]?.flatMap { $0 } ?? []
                    regular = split["regular"]?.flatMap { $0 } ?? []
                    post = split["post"]?.flatMap { $0 } ?? []
                } else if let list = try? container.decode([[Period]].self) {
                    regular = list.flatMap { $0 }
                }
            }
        }
        struct Meta: Decodable {
            let symbol: String
            let currency: String?
            let fullExchangeName: String?
            let instrumentType: String?
            let longName: String?
            let shortName: String?
            let regularMarketPrice: Double?
            let chartPreviousClose: Double?
            let previousClose: Double?
            let regularMarketDayHigh: Double?
            let regularMarketDayLow: Double?
            let regularMarketVolume: Double?
            let fiftyTwoWeekHigh: Double?
            let fiftyTwoWeekLow: Double?
            let exchangeTimezoneName: String?
            let priceHint: Int?
            let currentTradingPeriod: Current?
            let tradingPeriods: Periods?
        }
        let chart: Chart
    }

    private struct SearchEnvelope: Decodable { let quotes: [TickerMatch] }

    static func load(_ url: URL) async throws -> (Data, Int) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", forHTTPHeaderField: "User-Agent")
        let (data, response) = try await URLSession.shared.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    private static func url(_ host: String, _ path: String, _ items: [URLQueryItem]) throws -> URL {
        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.path = path
        components.queryItems = items
        guard let url = components.url else { throw MarketError.status(0) }
        return url
    }

    private static func get(_ path: String, _ items: [URLQueryItem]) async throws -> Data {
        let (data, code) = try await load(url("query1.finance.yahoo.com", path, items))
        guard (200..<300).contains(code) else { throw code == 404 ? MarketError.notFound(items.first?.value ?? "") : MarketError.status(code) }
        return data
    }

    static func authedData(_ path: String, _ items: [URLQueryItem]) async throws -> Data {
        for attempt in 0..<2 {
            let crumb = try await YahooAuth.shared.crumb(refresh: attempt > 0)
            let (data, code) = try await load(url("query2.finance.yahoo.com", path, items + [URLQueryItem(name: "crumb", value: crumb)]))
            if code == 401 || code == 403 { continue }
            guard (200..<300).contains(code) else { throw code == 404 ? MarketError.notFound(path) : MarketError.status(code) }
            return data
        }
        throw MarketError.status(401)
    }

    static func authed(_ path: String, _ items: [URLQueryItem]) async throws -> YValue {
        let data = try await authedData(path, items)
        return try JSONDecoder().decode(YValue.self, from: data)
    }

    private final class ChartBox: @unchecked Sendable {
        let chart: MarketChart
        let fetchedAt: Date
        init(chart: MarketChart, fetchedAt: Date) { self.chart = chart; self.fetchedAt = fetchedAt }
    }

    private final class SummaryBox: @unchecked Sendable {
        let summary: QuoteSummary
        let fetchedAt: Date
        init(summary: QuoteSummary, fetchedAt: Date) { self.summary = summary; self.fetchedAt = fetchedAt }
    }

    nonisolated(unsafe) private static let chartMemory: NSCache<NSString, ChartBox> = {
        let cache = NSCache<NSString, ChartBox>()
        cache.countLimit = 120
        return cache
    }()

    nonisolated(unsafe) private static let summaryMemory: NSCache<NSString, SummaryBox> = {
        let cache = NSCache<NSString, SummaryBox>()
        cache.countLimit = 80
        return cache
    }()

    private static func chartCacheKey(_ symbol: String, range: ChartRange) -> String {
        "\(symbol.uppercased())-\(range.rawValue)"
    }

    /// Synchronous memory lookup so QuoteDetail renders cached charts on frame 0 without a spinner.
    static func peekChart(_ symbol: String, range: ChartRange) -> MarketChart? {
        chartMemory.object(forKey: chartCacheKey(symbol, range: range) as NSString)?.chart
    }

    /// Synchronous memory lookup for cached quote fundamentals.
    static func peekSummary(_ symbol: String) -> QuoteSummary? {
        summaryMemory.object(forKey: symbol.uppercased() as NSString)?.summary
    }

    @concurrent static func cachedChart(_ symbol: String, range: ChartRange) async -> (chart: MarketChart, fetchedAt: Date)? {
        let key = chartCacheKey(symbol, range: range)
        if let hit = chartMemory.object(forKey: key as NSString) {
            return (hit.chart, hit.fetchedAt)
        }
        guard let entry = DiskCache.load(namespace: "market-chart", key: key),
              let parsed = try? parseChart(data: entry.payload, symbol: symbol, range: range, night: nil) else { return nil }
        chartMemory.setObject(ChartBox(chart: parsed, fetchedAt: entry.fetchedAt), forKey: key as NSString)
        return (parsed, entry.fetchedAt)
    }

    /// Pre-warms 1D chart and quote summary into memory and disk cache so opening the ticker is instant.
    @concurrent static func warmQuote(_ symbol: String) async {
        let sym = symbol.uppercased()
        async let dayChart: Void = {
            let key = chartCacheKey(sym, range: .day)
            let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 120 : 20 * 60
            if let hit = chartMemory.object(forKey: key as NSString), Date.now.timeIntervalSince(hit.fetchedAt) < ttl { return }
            _ = try? await chart(sym, range: .day)
        }()
        async let info: Void = {
            _ = try? await summary(sym)
        }()
        _ = await (dayChart, info)
    }

    private static let summaryInflight = MarketInflight<QuoteSummary>()
    private static let chartInflight = MarketInflight<MarketChart>()
    private static let dailyHistoryInflight = MarketInflight<Data>()

    @concurrent static func summary(_ symbol: String) async throws -> QuoteSummary {
        let key = symbol.uppercased()
        let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 2 * 3600 : 12 * 3600
        if let hit = summaryMemory.object(forKey: key as NSString), Date.now.timeIntervalSince(hit.fetchedAt) < ttl {
            return hit.summary
        }
        return try await summaryInflight.run(key) {
            if let hit = summaryMemory.object(forKey: key as NSString), Date.now.timeIntervalSince(hit.fetchedAt) < ttl {
                return hit.summary
            }
            let cached = DiskCache.load(namespace: "quote-summary", key: key)
            if let cached, Date.now.timeIntervalSince(cached.fetchedAt) < ttl,
               let root = try? JSONDecoder().decode(YValue.self, from: cached.payload),
               let result = root["quoteSummary"]?["result"]?.array.first {
                let parsed = QuoteSummary(root: result)
                summaryMemory.setObject(SummaryBox(summary: parsed, fetchedAt: cached.fetchedAt), forKey: key as NSString)
                return parsed
            }
            let modules = "price,summaryDetail,defaultKeyStatistics,financialData,assetProfile,calendarEvents,recommendationTrend,earnings,earningsHistory,fundProfile,topHoldings"
            do {
                let data = try await authedData("/v10/finance/quoteSummary/\(symbol)", [URLQueryItem(name: "modules", value: modules)])
                let root = try JSONDecoder().decode(YValue.self, from: data)
                guard let result = root["quoteSummary"]?["result"]?.array.first else { throw MarketError.notFound(symbol) }
                let now = Date.now
                let parsed = QuoteSummary(root: result)
                summaryMemory.setObject(SummaryBox(summary: parsed, fetchedAt: now), forKey: key as NSString)
                DiskCache.save(namespace: "quote-summary", key: key, payload: data, at: now)
                return parsed
            } catch MarketError.notFound {
                throw MarketError.notFound(symbol)
            } catch {
                if let cached, Date.now.timeIntervalSince(cached.fetchedAt) < 7 * 86_400,
                   let root = try? JSONDecoder().decode(YValue.self, from: cached.payload),
                   let result = root["quoteSummary"]?["result"]?.array.first {
                    let parsed = QuoteSummary(root: result)
                    summaryMemory.setObject(SummaryBox(summary: parsed, fetchedAt: cached.fetchedAt), forKey: key as NSString)
                    return parsed
                }
                throw error
            }
        }
    }

    @concurrent static func quotes(_ symbols: [String]) async throws -> [MarketQuote] {
        guard !symbols.isEmpty else { return [] }
        async let rootTask = authed("/v7/finance/quote", [URLQueryItem(name: "symbols", value: symbols.joined(separator: ","))])
        async let nightTask = Overnight.inSession() ? Overnight.trades(symbols) : [:]
        let root = try await rootTask
        let quotes = (root["quoteResponse"]?["result"]?.array ?? []).compactMap(MarketQuote.init)
        let trades = await nightTask
        guard !trades.isEmpty else { return quotes }
        return quotes.map { quote in
            guard quote.currency == "USD", ["EQUITY", "ETF"].contains(quote.type ?? "") else { return quote }
            return quote.applyingOvernight(trades[quote.symbol])
        }
    }

    @concurrent static func sparks(_ symbols: [String]) async throws -> [String: Spark] {
        guard !symbols.isEmpty else { return [:] }
        let data = try await get("/v7/finance/spark", [
            URLQueryItem(name: "symbols", value: symbols.prefix(20).joined(separator: ",")),
            URLQueryItem(name: "range", value: "1d"), URLQueryItem(name: "interval", value: "5m"),
            URLQueryItem(name: "includePrePost", value: "true"),
        ])
        var result: [String: Spark] = [:]
        for item in try JSONDecoder().decode(YValue.self, from: data)["spark"]?["result"]?.array ?? [] {
            guard case .string(let symbol)? = item["symbol"], let response = item["response"]?.array.first else { continue }
            let closes = (response["indicators"]?["quote"]?.array.first?["close"]?.array ?? []).compactMap(\.raw)
            guard closes.count > 1 else { continue }
            let meta = response["meta"]
            result[symbol] = Spark(points: closes, baseline: meta?["chartPreviousClose"]?.raw ?? meta?["previousClose"]?.raw)
        }
        return result
    }

    private final class SearchBox: @unchecked Sendable {
        let matches: [TickerMatch]
        let fetchedAt: Date
        init(matches: [TickerMatch], fetchedAt: Date) { self.matches = matches; self.fetchedAt = fetchedAt }
    }

    nonisolated(unsafe) private static let searchMemory: NSCache<NSString, SearchBox> = {
        let cache = NSCache<NSString, SearchBox>()
        cache.countLimit = 120
        return cache
    }()

    /// Dedicated session for interactive search so typing never waits behind background warmups or screener sweeps.
    private static let searchSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.httpMaximumConnectionsPerHost = 6
        config.timeoutIntervalForRequest = 10
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    static func peekSearch(_ query: String) -> [TickerMatch]? {
        let key = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty, let hit = searchMemory.object(forKey: key as NSString),
              Date.now.timeIntervalSince(hit.fetchedAt) < 12 * 3600 else { return nil }
        return hit.matches
    }

    @concurrent static func search(_ query: String) async throws -> [TickerMatch] {
        let key = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let hit = searchMemory.object(forKey: key as NSString), Date.now.timeIntervalSince(hit.fetchedAt) < 12 * 3600 {
            return hit.matches
        }
        let cached = DiskCache.load(namespace: "ticker-search", key: key)
        if let cached, Date.now.timeIntervalSince(cached.fetchedAt) < 12 * 3600,
           let matches = try? JSONDecoder().decode(SearchEnvelope.self, from: cached.payload).quotes {
            searchMemory.setObject(SearchBox(matches: matches, fetchedAt: cached.fetchedAt), forKey: key as NSString)
            return matches
        }
        do {
            var request = URLRequest(url: try url("query1.finance.yahoo.com", "/v1/finance/search", [
                URLQueryItem(name: "q", value: query), URLQueryItem(name: "quotesCount", value: "30"),
                URLQueryItem(name: "newsCount", value: "0"), URLQueryItem(name: "listsCount", value: "0"),
                URLQueryItem(name: "enableFuzzyQuery", value: "false"),
            ]), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            request.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", forHTTPHeaderField: "User-Agent")
            let (data, response) = try await searchSession.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(code) else { throw code == 404 ? MarketError.notFound(query) : MarketError.status(code) }
            let matches = try JSONDecoder().decode(SearchEnvelope.self, from: data).quotes
            let now = Date.now
            searchMemory.setObject(SearchBox(matches: matches, fetchedAt: now), forKey: key as NSString)
            Task.detached(priority: .utility) {
                DiskCache.save(namespace: "ticker-search", key: key, payload: data, at: now)
            }
            return matches
        } catch {
            if let cached, let matches = try? JSONDecoder().decode(SearchEnvelope.self, from: cached.payload).quotes {
                searchMemory.setObject(SearchBox(matches: matches, fetchedAt: cached.fetchedAt), forKey: key as NSString)
                return matches
            }
            throw error
        }
    }

    private static func dailyHistoryData(_ symbol: String, from start: Date) async throws -> Data {
        let dayBucket = Int(start.timeIntervalSince1970 / 86_400)
        let key = "\(symbol.uppercased())-\(dayBucket)"
        let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 15 * 60 : 12 * 3600
        return try await dailyHistoryInflight.run(key) {
            let cached = DiskCache.load(namespace: "daily-history", key: key)
            if let cached, Date.now.timeIntervalSince(cached.fetchedAt) < ttl {
                return cached.payload
            }
            do {
                let data = try await get("/v8/finance/chart/\(symbol)", [
                    URLQueryItem(name: "period1", value: String(Int(start.timeIntervalSince1970))),
                    URLQueryItem(name: "period2", value: String(Int(Date.now.timeIntervalSince1970))),
                    URLQueryItem(name: "interval", value: "1d"), URLQueryItem(name: "events", value: "div,split"),
                ])
                DiskCache.save(namespace: "daily-history", key: key, payload: data)
                return data
            } catch {
                if let cached, Date.now.timeIntervalSince(cached.fetchedAt) < 7 * 86_400 {
                    return cached.payload
                }
                throw error
            }
        }
    }

    @concurrent static func portfolioHistory(_ symbol: String, from start: Date) async throws -> [HistoryPoint] {
        let data = try await dailyHistoryData(symbol, from: start)
        guard let result = try JSONDecoder().decode(YValue.self, from: data)["chart"]?["result"]?.array.first else { throw MarketError.notFound(symbol) }
        guard result["meta"]?["currency"]?.text == "USD" else {
            throw PortfolioHistoryError.unavailable("Currency conversion history is unavailable for \(symbol).")
        }
        if case let .object(splits)? = result["events"]?["splits"], !splits.isEmpty {
            throw PortfolioHistoryError.unavailable("A stock split in \(symbol) needs reconciliation before this range can be shown.")
        }
        return HistoryPoint.parse(result)
    }

    @concurrent static func history(_ symbol: String, from start: Date) async throws -> [HistoryPoint] {
        let data: Data
        do {
            data = try await dailyHistoryData(symbol, from: start)
        } catch MarketError.notFound { throw MarketError.notFound(symbol) }
        guard let result = try JSONDecoder().decode(YValue.self, from: data)["chart"]?["result"]?.array.first else { throw MarketError.notFound(symbol) }
        return HistoryPoint.parse(result)
    }

    @concurrent static func priceWatchQuote(_ symbol: String) async throws -> PriceWatchQuote {
        let data = try await get("/v8/finance/chart/\(symbol)", [
            URLQueryItem(name: "range", value: "1d"), URLQueryItem(name: "interval", value: "1m"),
            URLQueryItem(name: "includePrePost", value: "true"),
        ])
        guard let chart = try JSONDecoder().decode(YValue.self, from: data)["chart"]?["result"]?.array.first,
              chart["meta"]?["symbol"]?.text?.uppercased() == symbol.uppercased(),
              let quote = PriceWatchQuote.parse(chart) else { throw MarketError.notFound(symbol) }
        return quote
    }

    @concurrent static func chart(_ symbol: String, range: ChartRange) async throws -> MarketChart {
        let key = chartCacheKey(symbol, range: range)
        return try await chartInflight.run(key) {
            var query = range.query
            if range == .week || range == .month, OptionSymbol(symbol) != nil { query.interval = "1d"; query.prePost = false }
            async let night = range == .day && Overnight.inSession() ? Overnight.trade(symbol.uppercased()) : nil
            let data: Data
            do {
                data = try await get("/v8/finance/chart/\(symbol)", [
                    URLQueryItem(name: "range", value: query.range), URLQueryItem(name: "interval", value: query.interval),
                    URLQueryItem(name: "includePrePost", value: query.prePost ? "true" : "false"),
                    URLQueryItem(name: "events", value: "div,splits"),
                ])
            } catch MarketError.notFound { throw MarketError.notFound(symbol) }
            let trade = await night
            let chart = try parseChart(data: data, symbol: symbol, range: range, night: trade)
            let now = Date.now
            chartMemory.setObject(ChartBox(chart: chart, fetchedAt: now), forKey: key as NSString)
            DiskCache.save(namespace: "market-chart", key: key, payload: data, at: now)
            return chart
        }
    }

    private static func parseChart(data: Data, symbol: String, range: ChartRange, night: MarketTick?) throws -> MarketChart {
        var query = range.query
        if range == .week || range == .month, OptionSymbol(symbol) != nil { query.interval = "1d"; query.prePost = false }
        guard let result = try JSONDecoder().decode(ChartEnvelope.self, from: data).chart.result?.first,
              let rawPrice = result.meta.regularMarketPrice else { throw MarketError.notFound(symbol) }
        let meta = result.meta
        let (currency, divisor) = MinorCurrency.major(meta.currency)
        let scaled = { (value: Double?) in value.map { $0 / divisor } }
        let price = rawPrice / divisor
        let session = { (period: ChartEnvelope.Period?) in
            period.map { MarketSession(start: Date(timeIntervalSince1970: $0.start), end: Date(timeIntervalSince1970: $0.end)) }
        }
        let regularHours = (meta.tradingPeriods?.regular ?? []).compactMap(session)
        let bars = result.indicators.quote.first
        let closes = (bars?.close ?? []).map(scaled)
        let opens = (bars?.open ?? []).map(scaled)
        var points: [PricePoint] = []
        var run = 0
        for (index, stamp) in (result.timestamp ?? []).enumerated() {
            guard index < closes.count else { continue }
            let carried = range == .day || range == .week ? points.last?.close : nil
            guard let close = closes[index] ?? carried else { continue }
            if range.intraday, index > 0, index + 1 < closes.count, let before = closes[index - 1], let after = closes[index + 1],
               abs(close - before) / before > 0.02, abs(close - after) / after > 0.02, abs(after - before) / before < 0.01 { continue }
            let date = Date(timeIntervalSince1970: stamp)
            let extended = query.prePost && !regularHours.isEmpty && !regularHours.contains { $0.start <= date && date <= $0.end }
            if let last = points.last, last.extended != extended { run += 1 }
            points.append(PricePoint(id: points.count, date: date, open: index < opens.count ? opens[index] : nil, close: close, extended: extended, run: run))
        }
        let current = meta.currentTradingPeriod
        var slots = points.count
        if range == .day, let last = points.last {
            var close = (meta.tradingPeriods?.post.last ?? meta.tradingPeriods?.regular.last).map { Date(timeIntervalSince1970: $0.end) }
            if meta.instrumentType == "OPTION" {
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = meta.exchangeTimezoneName.flatMap(TimeZone.init(identifier:)) ?? .current
                let optionClose = calendar.date(bySettingHour: 16, minute: 0, second: 0, of: last.date)
                close = [close, optionClose].compactMap { $0 }.min()
            }
            if let close, close > last.date { slots += Int(close.timeIntervalSince(last.date) / 120) }
        }
        var chart = MarketChart(
            symbol: meta.symbol,
            name: meta.longName ?? meta.shortName ?? meta.symbol,
            exchange: meta.fullExchangeName ?? "",
            currency: currency,
            instrument: meta.instrumentType ?? "",
            price: price,
            previousClose: scaled(range == .day ? (meta.chartPreviousClose ?? meta.previousClose) : meta.previousClose),
            dayHigh: scaled(meta.regularMarketDayHigh),
            dayLow: scaled(meta.regularMarketDayLow),
            volume: meta.regularMarketVolume,
            yearHigh: scaled(meta.fiftyTwoWeekHigh),
            yearLow: scaled(meta.fiftyTwoWeekLow),
            decimals: min(max(meta.priceHint ?? 2, 2), 6),
            divisor: divisor,
            timeZone: meta.exchangeTimezoneName.flatMap(TimeZone.init(identifier:)) ?? .current,
            points: points,
            slots: max(slots, 2),
            pre: session(current?.pre),
            regular: session(current?.regular),
            post: session(current?.post),
            events: ChartCatalyst.corporateActions(result.events)
        )
        if currency == "USD", ["EQUITY", "ETF"].contains(meta.instrumentType ?? ""), let trade = night, trade.symbol == meta.symbol {
            chart.overnightTrade = trade
        }
        return chart
    }
}

nonisolated enum Overnight {
    static func inSession(_ date: Date = .now) -> Bool {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let hour = calendar.component(.hour, from: date)
        return hour >= 20 || hour < 4
    }

    static func trade(_ symbol: String) async -> MarketTick? { await trades([symbol])[symbol] }

    static func trades(_ symbols: [String]) async -> [String: MarketTick] {
        let eligible = symbols.filter { $0.range(of: #"^[A-Z]{1,5}(-[A-Z])?$"#, options: .regularExpression) != nil }
        guard !eligible.isEmpty,
              let url = URL(string: "https://api.robinhood.com/marketdata/quotes/?symbols=\(eligible.map { $0.replacingOccurrences(of: "-", with: ".") }.joined(separator: ","))&bounds=24_5"),
              let response = try? await MarketClient.load(url), (200..<300).contains(response.1),
              let rows = (try? JSONDecoder().decode(YValue.self, from: response.0))?["results"]?.array else { return [:] }
        var trades: [String: MarketTick] = [:]
        for row in rows {
            guard let symbol = row["symbol"]?.text?.replacingOccurrences(of: ".", with: "-"), let trade = parse(row, symbol: symbol) else { continue }
            trades[symbol] = trade
        }
        return trades
    }

    /// Recent 5-minute bars including the overnight venue, which the chart source's 4 AM start leaves out.
    static func bars(_ symbols: Set<String>) async -> [String: [(date: Date, close: Double)]] {
        let eligible = symbols.filter { $0.range(of: #"^[A-Z]{1,5}(-[A-Z])?$"#, options: .regularExpression) != nil }.sorted()
        guard !eligible.isEmpty,
              let url = URL(string: "https://api.robinhood.com/marketdata/historicals/?symbols=\(eligible.map { $0.replacingOccurrences(of: "-", with: ".") }.joined(separator: ","))&interval=5minute&span=day&bounds=24_5"),
              let response = try? await MarketClient.load(url), (200..<300).contains(response.1),
              let rows = (try? JSONDecoder().decode(YValue.self, from: response.0))?["results"]?.array else { return [:] }
        var found: [String: [(date: Date, close: Double)]] = [:]
        for row in rows {
            guard let symbol = row["symbol"]?.text?.replacingOccurrences(of: ".", with: "-") else { continue }
            found[symbol] = (row["historicals"]?.array ?? []).compactMap { bar in
                if case .bool(true)? = bar["interpolated"] { return nil }
                guard let stamp = bar["begins_at"]?.text, let date = parseDate(stamp),
                      let close = bar["close_price"]?.text.flatMap(Double.init), close > 0 else { return nil }
                return (date, close)
            }
        }
        return found
    }

    static func parse(_ row: YValue, symbol: String, now: Date = .now) -> MarketTick? {
        guard let price = row["last_non_reg_trade_price"]?.text.flatMap(Double.init), price > 0,
              let stamp = row["venue_last_non_reg_trade_time"]?.text, let date = parseDate(stamp),
              inSession(date), date <= now.addingTimeInterval(60) else { return nil }
        return MarketTick(symbol: symbol, price: price, date: date)
    }

    private static func parseDate(_ text: String) -> Date? {
        let trimmed = text.replacingOccurrences(of: #"\.\d+"#, with: "", options: .regularExpression)
        return try? Date(trimmed, strategy: .iso8601)
    }
}

struct FlowLayout: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        return CGSize(width: proposal.width ?? rows.map(\.width).max() ?? 0, height: rows.last.map { $0.y + $0.height } ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.items {
                let size = subviews[index].sizeThatFits(.unspecified)
                subviews[index].place(at: CGPoint(x: x, y: bounds.minY + row.y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [(items: [Int], y: CGFloat, width: CGFloat, height: CGFloat)] {
        var rows: [(items: [Int], y: CGFloat, width: CGFloat, height: CGFloat)] = []
        var items: [Int] = [], x: CGFloat = 0, y: CGFloat = 0, height: CGFloat = 0
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(.unspecified)
            if !items.isEmpty && x + size.width > width {
                rows.append((items, y, x - spacing, height))
                y += height + spacing
                items = []; x = 0; height = 0
            }
            items.append(index)
            x += size.width + spacing
            height = max(height, size.height)
        }
        if !items.isEmpty { rows.append((items, y, x - spacing, height)) }
        return rows
    }
}
