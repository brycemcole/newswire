import SwiftUI

enum MarketSearchSelection {
    static func symbol(query: String, matchesQuery: String, firstMatch: String?) -> String {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return matchesQuery == trimmed ? firstMatch ?? trimmed : trimmed
    }
}

nonisolated struct Spark: Codable, Sendable, Hashable {
    let points: [Double]
    let baseline: Double?
}

enum FinancialFreshnessPreview {
    static var active: Bool {
        #if DEBUG
        CommandLine.arguments.contains("-financialFreshnessPreview")
        #else
        false
        #endif
    }

    /// Fixed clock for the DEBUG preview: Monday 2026-10-19 15:00 UTC, inside the regular session.
    static let now = ISO8601DateFormatter().date(from: "2026-10-19T15:00:00Z")!

    static var expired: Bool {
        #if DEBUG
        CommandLine.arguments.contains("-financialFreshnessExpired")
        #else
        false
        #endif
    }
}

enum MarketLoadState: Equatable {
    case loading
    case loaded
    case unavailable
}

#if DEBUG
enum MarketSearchFixture: String {
    case loading, empty, failure, cached, retry

    static var launch: MarketSearchFixture? {
        guard let index = CommandLine.arguments.firstIndex(of: "-marketSearchFixture"),
              let value = CommandLine.arguments.dropFirst(index + 1).first else { return nil }
        return MarketSearchFixture(rawValue: value)
    }

    var delay: Duration { self == .loading ? .seconds(60) : .milliseconds(80) }

    func matches(attempt: Int) throws -> [TickerMatch] {
        switch self {
        case .loading: return []
        case .empty: return []
        case .failure, .cached: throw MarketError.status(503)
        case .retry:
            if attempt == 0 { throw MarketError.status(503) }
            return Self.sampleMatches
        }
    }

    static let sampleMatches = [
        TickerMatch(symbol: "AAPL", shortname: "Apple Inc.", longname: "Apple Inc.", quoteType: "EQUITY", exchDisp: "NASDAQ"),
        TickerMatch(symbol: "MSFT", shortname: "Microsoft", longname: "Microsoft Corporation", quoteType: "EQUITY", exchDisp: "NASDAQ"),
    ]
}
#endif

enum MarketSearchRecovery {
    static func shouldKeepCachedResults(matchesQuery: String, query: String) -> Bool {
        matchesQuery == query
    }
}

nonisolated enum QuoteFreshness: Equatable, Sendable {
    /// App policy: a source timestamp this old during an expected-live window counts as delayed.
    static let liveWindow: TimeInterval = 20 * 60

    case live
    case closed
    case delayed(minutes: Int)
    case unavailable
    case unknown

    struct Notice: Equatable {
        let symbol: String
        let text: String
        let tint: Color
    }

    var notice: Notice? {
        switch self {
        case .delayed(let minutes): Notice(symbol: "clock.badge.exclamationmark", text: "Delayed \(minutes)m", tint: .orange)
        case .unavailable: Notice(symbol: "exclamationmark.triangle.fill", text: "Update failed", tint: .orange)
        case .unknown: Notice(symbol: "clock.badge.questionmark", text: "Source time unknown", tint: .secondary)
        case .live, .closed: nil
        }
    }
}

nonisolated enum QuoteFetchStatus: Equatable, Sendable {
    case ok
    case missing
    case failed
}

nonisolated struct MarketQuote: Codable, Sendable, Hashable, Identifiable {
    let symbol: String
    let name: String
    let type: String?
    let exchange: String?
    let currency: String
    private(set) var price: Double
    private(set) var change: Double
    private(set) var changePercent: Double
    let marketCap: Double?
    private(set) var extendedLabel: String?
    private(set) var extendedPercent: Double?
    let earnings: Date?
    let earningsEstimated: Bool
    /// Source timestamp of the selected price (pre, post, overnight or regular session), not a fetch time.
    private(set) var observedAt: Date?
    let regularPrice: Double
    private(set) var regularChange: Double = 0
    // Keep the regular observation separate when an extended trade replaces the displayed price.
    let regularObservedAt: Date?
    let regularPreviousClose: Double?

    var id: String { symbol }

    /// The move since the last regular close: after hours that is the session's change plus the after-hours move,
    /// where `change` alone is only the after-hours part. Pre-market and overnight prices already count from that close.
    var dayChange: Double { extendedLabel == "After" ? regularChange + change : change }
    var dayChangePercent: Double {
        let base = price - dayChange
        return base > 0 ? dayChange / base * 100 : changePercent
    }

    init?(_ value: YValue) {
        guard case .string(let symbol)? = value["symbol"], let rawPrice = value["regularMarketPrice"]?.raw else { return nil }
        let (currency, divisor) = MinorCurrency.major(value["currency"]?.text)
        let minor = { (key: String) in value[key]?.raw.map { $0 / divisor } }
        let price = rawPrice / divisor
        self.symbol = symbol
        self.currency = currency
        regularPrice = price
        let sessionChange = minor("regularMarketChange")
        regularChange = sessionChange ?? 0
        regularObservedAt = value["regularMarketTime"]?.date
        regularPreviousClose = minor("regularMarketPreviousClose") ?? sessionChange.map { price - $0 }
        name = value["longName"]?.text ?? value["shortName"]?.text ?? value["displayName"]?.text ?? symbol
        type = value["quoteType"]?.text
        exchange = value["fullExchangeName"]?.text
        marketCap = value["marketCap"]?.raw
        let state = value["marketState"]?.text ?? ""
        let regularTime = value["regularMarketTime"]?.raw ?? 0
        let pre = minor("preMarketPrice")
        let post = minor("postMarketPrice")
        if state.hasPrefix("PRE"), let pre, pre > 0,
           (value["preMarketTime"]?.raw ?? 0) >= regularTime {
            self.price = pre
            change = minor("preMarketChange") ?? pre - price
            changePercent = value["preMarketChangePercent"]?.raw ?? (pre - price) / price * 100
            extendedLabel = "Pre"
            extendedPercent = changePercent
            observedAt = value["preMarketTime"]?.date
        } else if state.hasPrefix("POST") || state == "CLOSED", let post, post > 0,
                  (value["postMarketTime"]?.raw ?? 0) >= regularTime {
            self.price = post
            change = minor("postMarketChange") ?? post - price
            changePercent = value["postMarketChangePercent"]?.raw ?? (post - price) / price * 100
            extendedLabel = "After"
            extendedPercent = changePercent
            observedAt = value["postMarketTime"]?.date
        } else {
            self.price = price
            change = minor("regularMarketChange") ?? 0
            changePercent = value["regularMarketChangePercent"]?.raw ?? 0
            extendedLabel = nil
            extendedPercent = nil
            observedAt = value["regularMarketTime"]?.date
        }
        earnings = value["earningsTimestampStart"]?.date ?? value["earningsTimestamp"]?.date
        if case .bool(true)? = value["isEarningsDateEstimate"] { earningsEstimated = true } else { earningsEstimated = false }
    }

    func applyingOvernight(_ trade: MarketTick?, now: Date = .now) -> MarketQuote {
        guard let trade, trade.symbol == symbol, currency == "USD", regularPrice > 0, trade.date > observedAt ?? .distantPast,
              now.timeIntervalSince(trade.date) < 8 * 3600 else { return self }
        var next = self
        next.price = trade.price
        next.change = trade.price - regularPrice
        next.changePercent = next.change / regularPrice * 100
        next.extendedLabel = "Overnight"
        next.extendedPercent = next.changePercent
        next.observedAt = trade.date
        return next
    }

    var extendedIcon: String { extendedLabel == "Pre" ? "sunrise" : extendedLabel == "Overnight" ? "moon.stars" : "moon" }
    var extendedDescription: String { extendedLabel == "Pre" ? "Premarket" : extendedLabel == "Overnight" ? "Overnight" : "After hours" }

    var kind: String {
        switch type {
        case "FUTURE": "Future"
        case "ETF": "ETF"
        case "CRYPTOCURRENCY": "Crypto"
        case "INDEX": "Index"
        case "CURRENCY": "FX"
        case "MUTUALFUND": "Fund"
        default: "Stock"
        }
    }

    var earningsTiming: String? {
        guard let earnings, !earningsEstimated else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        let hour = calendar.component(.hour, from: earnings)
        return hour > 0 && hour < 10 ? "Before open" : hour >= 16 ? "After close" : nil
    }

    func freshness(at now: Date) -> QuoteFreshness {
        guard let observedAt else { return .unknown }
        guard expectsLiveTrading(at: now) else { return .closed }
        let age = now.timeIntervalSince(observedAt)
        if age < -60 { return .unknown }
        if age <= QuoteFreshness.liveWindow { return .live }
        return .delayed(minutes: Int(age / 60))
    }

    private func expectsLiveTrading(at now: Date) -> Bool {
        switch type {
        case "CRYPTOCURRENCY": return true
        case "FUTURE", "CURRENCY": return MarketClock.futuresScheduled(now)
        case "INDEX": return MarketClock.session(on: now)?.contains(now) ?? false
        case "MUTUALFUND": return false
        default:
            guard MarketClock.session(on: now) != nil else { return false }
            return (4..<20).contains(MarketClock.calendar.component(.hour, from: now))
        }
    }
}

@Observable final class MarketBoard {
    static let shared = MarketBoard()
    static let earningsWatch = [
        "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA", "AVGO", "BRK-B", "LLY", "JPM", "V", "MA", "WMT", "XOM", "UNH", "ORCL",
        "COST", "HD", "PG", "JNJ", "NFLX", "ABBV", "BAC", "CRM", "AMD", "KO", "CVX", "MRK", "PEP", "TMO", "ADBE", "CSCO", "LIN", "ACN",
        "MCD", "WFC", "C", "ABT", "DIS", "INTU", "QCOM", "IBM", "GE", "CAT", "TXN", "AMGN", "VZ", "PM", "NOW", "ISRG", "GS", "MS", "AMAT",
        "MU", "LRCX", "KLAC", "INTC", "ADI", "PANW", "CRWD", "SNOW", "PLTR", "UBER", "SHOP", "ABNB", "COIN", "HOOD", "SBUX", "NKE", "BA",
        "LMT", "T", "PFE", "ARM", "SMCI", "DELL", "ANET", "MRVL", "TSM", "ASML", "FDX",
    ]

    nonisolated private struct SavedQuotes: Codable, Sendable {
        let quotes: [String: MarketQuote]
        let quotedAt: [String: Date]
    }

    nonisolated private struct SavedSnapshot: Codable, Sendable {
        let quotes: [String: MarketQuote]
        let sparks: [String: Spark]
        let quotedAt: [String: Date]
        let sparkedAt: [String: Date]
        let earningsCheckedAt: Date?
    }

    private(set) var quotes: [String: MarketQuote] = [:]
    private(set) var sparks: [String: Spark] = [:]
    private(set) var quoteStatus: [String: QuoteFetchStatus] = [:]
    private(set) var upcomingEarnings: [MarketQuote] = []
    private var quotedAt: [String: Date] = [:]
    private var sparkedAt: [String: Date] = [:]
    private var earningsCheckedAt: Date?
    @ObservationIgnored private var inFlightQuotes: Set<String> = []
    @ObservationIgnored private var inFlightSparks: Set<String> = []
    @ObservationIgnored private var restoreTask: Task<Void, Never>?
    @ObservationIgnored private var persistTask: Task<Void, Never>?
    @ObservationIgnored private let persistsToDisk: Bool
    @ObservationIgnored private let cacheNamespace: String
    @ObservationIgnored private let fetchQuotes: ([String]) async throws -> [MarketQuote]
    @ObservationIgnored private let fetchSparks: ([String]) async throws -> [String: Spark]
    @ObservationIgnored private let clock: () -> Date

    init(
        fetchQuotes: @escaping ([String]) async throws -> [MarketQuote] = { try await MarketClient.quotes($0) },
        fetchSparks: @escaping ([String]) async throws -> [String: Spark] = { try await MarketClient.sparks($0) },
        clock: @escaping () -> Date = { .now },
        persistsToDisk: Bool = true,
        cacheNamespace: String = "market-board"
    ) {
        self.fetchQuotes = fetchQuotes
        self.fetchSparks = fetchSparks
        self.clock = clock
        self.persistsToDisk = persistsToDisk
        self.cacheNamespace = cacheNamespace
        if persistsToDisk {
            let loadedDedicated = restoreQuotesSync()
            restoreTask = Task { [weak self] in
                await self?.restoreFromDisk(hadDedicatedQuotes: loadedDedicated)
            }
        }
    }

    /// Restores quotes before the first frame so portfolio cards open on the last displayed balance.
    /// Sparks and earnings history stay off the main thread in `restoreFromDisk`.
    private func restoreQuotesSync() -> Bool {
        guard let saved = DiskCache.load(namespace: cacheNamespace, key: "quotes", as: SavedQuotes.self)?.value else {
            return false
        }
        var restoredEarnings = false
        for (sym, quote) in saved.quotes {
            quotes[sym] = quote
            quotedAt[sym] = saved.quotedAt[sym]
            quoteStatus[sym] = .ok
            if quote.earnings != nil { restoredEarnings = true }
        }
        if restoredEarnings { rebuildUpcomingEarnings() }
        return true
    }

    private func restoreFromDisk(hadDedicatedQuotes: Bool) async {
        let namespace = cacheNamespace
        let loaded = await Task.detached(priority: .utility) {
            DiskCache.load(namespace: namespace, key: "snapshot", as: SavedSnapshot.self)
        }.value
        guard let saved = loaded?.value else { return }
        var restoredEarnings = false
        var restoredLegacyQuotes = false
        for (sym, quote) in saved.quotes where quotes[sym] == nil {
            quotes[sym] = quote
            quotedAt[sym] = saved.quotedAt[sym]
            quoteStatus[sym] = .ok
            if quote.earnings != nil { restoredEarnings = true }
            restoredLegacyQuotes = true
        }
        for (sym, spark) in saved.sparks where sparks[sym] == nil {
            sparks[sym] = spark
            sparkedAt[sym] = saved.sparkedAt[sym]
        }
        if earningsCheckedAt == nil { earningsCheckedAt = saved.earningsCheckedAt }
        if restoredEarnings { rebuildUpcomingEarnings() }
        if !hadDedicatedQuotes && restoredLegacyQuotes { persistQuotes() }
    }

    private func persistQuotes() {
        guard persistsToDisk else { return }
        let saved = SavedQuotes(quotes: quotes, quotedAt: quotedAt)
        DiskCache.save(namespace: cacheNamespace, key: "quotes", value: saved, at: clock())
    }

    private func schedulePersist() {
        guard persistsToDisk else { return }
        persistTask?.cancel()
        let namespace = cacheNamespace
        let stamp = clock()
        let savedQuotes = SavedQuotes(quotes: quotes, quotedAt: quotedAt)
        let snapshot = SavedSnapshot(quotes: quotes, sparks: sparks, quotedAt: quotedAt, sparkedAt: sparkedAt, earningsCheckedAt: earningsCheckedAt)
        persistTask = Task.detached(priority: .utility) {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            DiskCache.save(namespace: namespace, key: "quotes", value: savedQuotes, at: stamp)
            DiskCache.save(namespace: namespace, key: "snapshot", value: snapshot, at: stamp)
        }
    }

    private func stale(_ stamp: Date?, _ limit: TimeInterval) -> Bool {
        stamp.map { clock().timeIntervalSince($0) > limit } ?? true
    }

    private var quoteTTL: TimeInterval {
        let now = clock()
        return (MarketClock.isExtendedTrading(now) || MarketClock.futuresScheduled(now)) ? 25 : 15 * 60
    }

    private var sparkTTL: TimeInterval {
        let now = clock()
        return (MarketClock.isExtendedTrading(now) || MarketClock.futuresScheduled(now)) ? 90 : 30 * 60
    }

    #if DEBUG
    func seedFreshnessPreview(now: Date) {
        func quote(_ symbol: String, _ name: String, price: Double, minutesAgo: Double?) -> MarketQuote? {
            let stamp = minutesAgo.map { ",\"regularMarketTime\":\(Int(now.addingTimeInterval(-$0 * 60).timeIntervalSince1970))" } ?? ""
            let json = #"{"symbol":"\#(symbol)","longName":"\#(name)","quoteType":"ETF","regularMarketPrice":\#(price)\#(stamp),"regularMarketChange":1.2,"regularMarketChangePercent":0.45,"marketState":"REGULAR"}"#
            return (try? JSONDecoder().decode(YValue.self, from: Data(json.utf8))).flatMap(MarketQuote.init)
        }
        let fresh: [(String, String, Double, Double?)] = [
            ("SPY", "SPDR S&P 500", 681.2, 45), ("^VIX", "CBOE Volatility Index", 15.2, 2), ("NVDA", "NVIDIA", 182.4, nil),
        ]
        for (symbol, name, price, minutes) in fresh {
            if let item = quote(symbol, name, price: price, minutesAgo: minutes) { quotes[symbol] = item; quoteStatus[symbol] = .ok }
        }
        if let qqq = quote("QQQ", "Invesco QQQ Trust", price: 612.4, minutesAgo: 10) {
            quotes[qqq.symbol] = qqq
            quoteStatus["QQQ"] = .failed
        }
        quoteStatus["IWM"] = .failed
    }
    #endif

    /// Freshness of the cached quote for a symbol, or nil when the board has never been asked for it.
    func freshness(of symbol: String, now: Date = .now) -> QuoteFreshness? {
        switch quoteStatus[symbol] {
        case .failed?, .missing?: return .unavailable
        case .ok?, nil: return quotes[symbol]?.freshness(at: now)
        }
    }

    func refresh(quotes wanted: [String], sparks sparkWanted: [String]) async {
        if let restoreTask { await restoreTask.value; self.restoreTask = nil }
        let qLimit = quoteTTL
        let sLimit = sparkTTL
        let needQuotes = Array(Set(wanted.filter { stale(quotedAt[$0], qLimit) && !inFlightQuotes.contains($0) }))
        let needSparks = Array(Set(sparkWanted.filter { stale(sparkedAt[$0], sLimit) && !inFlightSparks.contains($0) }).prefix(20))
        guard !needQuotes.isEmpty || !needSparks.isEmpty else { return }
        inFlightQuotes.formUnion(needQuotes)
        inFlightSparks.formUnion(needSparks)
        defer {
            inFlightQuotes.subtract(needQuotes)
            inFlightSparks.subtract(needSparks)
        }
        let quoteTask: Task<Result<[MarketQuote], Error>, Never> = Task {
            if needQuotes.isEmpty { return .success([]) }
            do { return .success(try await fetchQuotes(needQuotes)) } catch { return .failure(error) }
        }
        let sparkTask: Task<[String: Spark]?, Never> = Task {
            needSparks.isEmpty ? nil : (try? await fetchSparks(needSparks))
        }
        let quoteResult = await quoteTask.value
        let s = await sparkTask.value
        guard !Task.isCancelled else { return }
        var changed = false
        var quotesChanged = false
        var earningsChanged = false
        switch quoteResult {
        case .success(let found):
            let returned = Set(found.map(\.symbol))
            let stamp = clock()
            for quote in found {
                if quotes[quote.symbol]?.earnings != quote.earnings { earningsChanged = true }
                quotes[quote.symbol] = quote
                quotedAt[quote.symbol] = stamp
                quoteStatus[quote.symbol] = .ok
                changed = true
                quotesChanged = true
            }
            for symbol in needQuotes where !returned.contains(symbol) { quoteStatus[symbol] = .missing }
        case .failure:
            for symbol in needQuotes { quoteStatus[symbol] = .failed }
        }
        for (symbol, spark) in s ?? [:] { sparks[symbol] = spark; sparkedAt[symbol] = clock(); changed = true }
        if earningsChanged { rebuildUpcomingEarnings() }
        if quotesChanged { persistQuotes() }
        if changed { schedulePersist() }
    }

    /// Earnings dates for the 80+ bellwether names only change daily; refresh at most every 12 hours instead of every 30 seconds.
    func refreshEarningsWatch() async {
        guard stale(earningsCheckedAt, 12 * 3600) else { return }
        do {
            let found = try await fetchQuotes(Self.earningsWatch)
            guard !Task.isCancelled else { return }
            let stamp = clock()
            for quote in found { quotes[quote.symbol] = quote; quotedAt[quote.symbol] = stamp; quoteStatus[quote.symbol] = .ok }
            earningsCheckedAt = stamp
            rebuildUpcomingEarnings()
            schedulePersist()
        } catch {}
    }

    private func rebuildUpcomingEarnings() {
        let start = Calendar.current.startOfDay(for: clock())
        let end = start.addingTimeInterval(45 * 86_400)
        upcomingEarnings = quotes.values.filter { quote in
            guard let date = quote.earnings else { return false }
            return date >= start && date < end
        }
        .sorted { ($0.earnings ?? .distantFuture, $0.symbol) < ($1.earnings ?? .distantFuture, $1.symbol) }
    }
}

private struct SearchSky: ViewModifier {
    let page: Bool
    @State private var scroll = SkyScroll()

    func body(content: Content) -> some View {
        if page {
            content
                .scrollContentBackground(.hidden)
                .background { TwilightSky(scroll: scroll, tab: .search) }
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    min(max(geometry.contentOffset.y + geometry.contentInsets.top, 0), SkyScroll.fadeDistance)
                } action: { _, offset in
                    scroll.offset = offset
                }
        } else {
            content
        }
    }
}

struct MarketSearchSheet: View, Equatable {
    private static let watchlistPreviewCount = 5
    static let financeSymbols: [(String, String)] = [("^KS11", "KOSPI"), ("^N225", "NIKKEI"), ("^HSI", "HANG SENG"), ("^GDAXI", "DAX"), ("^FTSE", "FTSE"),
                                                     ("^TNX", "US 10Y"), ("DX-Y.NYB", "DOLLAR"), ("JPY=X", "USD/JPY"), ("CL=F", "WTI"), ("GC=F", "GOLD")]

    /// Preloads Search tab quotes and institutional cache so opening Search is fast without saturating launch bandwidth.
    static func preloadOverview() async {
        let pinned = MarketRecents.popular + MarketRecents.all + financeSymbols.map(\.0) + Watchlist.shared.symbols
        async let quotes: Void = MarketBoard.shared.refresh(quotes: pinned, sparks: pinned)
        async let inst: Void = InstitutionalDiscoveryStore.shared.refreshIfNeeded()
        _ = await (quotes, inst)
    }
    @Binding var detent: DockDetent
    /// A full page in the Search tab: the system search field replaces the sheet's own.
    var page = false
    let onSelect: (String) -> Void
    var onAsk: (String) -> Void = { _ in }
    @State private var ownQuery = ""
    @State private var pageSearch = PageSearchState.shared
    @State private var matches: [TickerMatch] = []
    @State private var matchesQuery = ""
    @State private var failedQuery: String?
    @State private var searchRetry = 0
    @State private var recents = MarketRecents.all
    @State private var showAllWatchlist = false
    @AppStorage("searchMoverPreset") private var moverID = "gainers"
    @State private var institutionSide = "buying"
    @State private var board = MarketBoard.shared
    @State private var screeners = ScreenerStore.shared
    @State private var screenerPreset: ScreenerPreset?
    @State private var watchlist = Watchlist.shared
    @State private var institutional = InstitutionalDiscoveryStore.shared
    @State private var followedInstitutions = FollowedInstitutionStore.shared
    @State private var institutionMatches: [DataPayload.Row] = []
    /// Every listing a search has returned this session, so the next keystroke can answer from memory before the network does.
    @State private var seenMatches: [String: TickerMatch] = [:]
    @State private var selection: TextSelection?
    @FocusState private var searching: Bool

    /// In the Search tab the query comes from the tab bar's search field.
    private var query: String {
        get { page ? pageSearch.text : ownQuery }
        nonmutating set { if page { pageSearch.text = newValue } else { ownQuery = newValue } }
    }

    private var trimmed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The dock re-renders on every frame of a drag; its closures never compare equal, so without this the whole overview rebuilt each frame.
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.detent == rhs.detent }

    var body: some View {
        VStack(spacing: 0) {
            if !page {
                searchBar
                    .padding(.horizontal, MarketDock.barInset)
                    .padding(.bottom, MarketDock.barInset)
            }
            if trimmed.isEmpty {
                if page ? pageSearch.presented : searching {
                    focusedSuggestions
                } else {
                    overview
                }
            } else {
                suggestions
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .onChange(of: pageSearch.submissions) { if page { submit() } }
        #if DEBUG
        .onAppear {
            if let index = CommandLine.arguments.firstIndex(of: "-searchQuery"), let text = CommandLine.arguments.dropFirst(index + 1).first {
                query = text
                if MarketSearchFixture.launch == .cached {
                    matches = MarketSearchFixture.sampleMatches
                    matchesQuery = text.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
        #endif
        // The keyboard covers most of the dock, so search at full height, and drop focus when it is pulled back down.
        .onChange(of: searching) { _, focused in
            if focused {
                detent = .large
                selectQuery()
            }
        }
        .onChange(of: detent) { _, value in
            if value != .large { searching = false }
        }
        .task(id: "\(trimmed):\(searchRetry)") {
            let text = trimmed
            if text.count < 3 { institutionMatches = [] }
            failedQuery = nil
            guard !text.isEmpty else { return }
#if DEBUG
            let fixture = MarketSearchFixture.launch
#else
            let fixture: Never? = nil
#endif
            // Instant hit from in-memory search cache: skip the debounce.
            if fixture == nil, searchRetry == 0, let cached = MarketClient.peekSearch(text) {
                matches = cached
                matchesQuery = text
                remember(cached)
                let symbols = cached.map(\.symbol)
                await withTaskGroup(of: Void.self) { group in
                    if text.count >= 3 {
                        group.addTask {
                            let found = await institutional.searchManagers(text)
                            guard !Task.isCancelled else { return }
                            await MainActor.run { institutionMatches = found }
                        }
                    }
                    group.addTask {
                        await board.refresh(quotes: symbols, sparks: symbols)
                    }
                }
                return
            }

#if DEBUG
            do { try await Task.sleep(for: fixture?.delay ?? .milliseconds(120)) } catch { return }
#else
            do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
#endif
            guard !Task.isCancelled else { return }
            let managerTask: Task<[DataPayload.Row], Never>? = text.count >= 3 ? Task {
                await institutional.searchManagers(text)
            } : nil
            defer { managerTask?.cancel() }

            var quoteTask: Task<Void, Never>?
            defer { quoteTask?.cancel() }

            do {
                let found: [TickerMatch]
#if DEBUG
                if let fixture { found = try fixture.matches(attempt: searchRetry) }
                else { found = try await MarketClient.search(text) }
#else
                found = try await MarketClient.search(text)
#endif
                guard !Task.isCancelled else { return }
                matches = found
                matchesQuery = text
                remember(found)
                let symbols = found.map(\.symbol)
                quoteTask = Task { await board.refresh(quotes: symbols, sparks: symbols) }
                if let managerTask {
                    let managersFound = await managerTask.value
                    guard !Task.isCancelled else { return }
                    institutionMatches = managersFound
                }
                await quoteTask?.value
            } catch {
                // Typing the next letter cancels this request; that is not a failure to show.
                guard !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
                failedQuery = text
                if let managerTask {
                    let managersFound = await managerTask.value
                    guard !Task.isCancelled else { return }
                    institutionMatches = managersFound
                }
            }
        }
        .sheet(item: $screenerPreset) { preset in
            ScreenerSheet(preset: preset, store: screeners) { choose($0) }
        }
        .tabActiveTask(tab: page ? .search : nil, id: page) {
            while !Task.isCancelled {
                if trimmed.isEmpty {
                    let pinned = MarketRecents.popular + recents + Self.financeSymbols.map(\.0) + watchlist.symbols
                    async let quotes: Void = board.refresh(quotes: pinned, sparks: pinned)
                    async let earnings: Void = board.refreshEarningsWatch()
                    async let screeners: Void = refreshScreeners()
                    async let inst: Void = institutional.refreshIfNeeded()
                    _ = await (quotes, earnings, screeners, inst)
                }
                let active = MarketClock.isExtendedTrading() || MarketClock.futuresScheduled(.now)
                do { try await Task.sleep(for: .seconds(active ? 30 : 300)) } catch { return }
            }
        }
    }

    private var searchBar: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                searchField
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search markets", text: $ownQuery, selection: $selection)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searching)
                .onSubmit(submit)
            if !query.isEmpty {
                Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 48)
        .contentShape(.capsule)
        .onTapGesture { searching = true }
        .glassEffect(.regular.interactive(), in: .capsule)
    }

    private func submit() {
        if let command = TerminalCommand.parse(query) { choose(command.token) }
        else { choose(MarketSearchSelection.symbol(query: query, matchesQuery: matchesQuery, firstMatch: matches.first?.symbol)) }
    }

    /// Focusing a field that already holds a query selects it, so typing replaces it. Deferred a tick so the tap's own caret placement doesn't override it.
    private func selectQuery() {
        guard !query.isEmpty else { return }
        Task { @MainActor in
            await Task.yield()
            guard searching, !query.isEmpty else { return }
            selection = TextSelection(range: query.startIndex..<query.endIndex)
        }
    }

    private var suggestions: some View {
        let listings = shownMatches
        let filers = shownInstitutions
        let searchFailed = failedQuery == trimmed
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let command = TerminalCommand.parse(trimmed) {
                    Button { choose(command.token) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "terminal").foregroundStyle(Color.wireAccent).frame(width: 24)
                            Text(command.title).font(.body.weight(.semibold)).lineLimit(1)
                            Spacer()
                            Image(systemName: "return").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 20)
                        .frame(minHeight: 52)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    Divider().padding(.leading, 20)
                }
                ForEach(TickerMatch.grouped(listings), id: \.first.id) { group in
                    Button { choose(group.first.symbol) } label: {
                        MarketRow(symbol: group.first.symbol, title: group.first.title,
                                  tag: [group.first.kind, group.first.marketLabel].filter { !$0.isEmpty }.joined(separator: " · "),
                                  quote: board.quotes[group.first.symbol], spark: board.sparks[group.first.symbol], hidesMissingQuote: true)
                    }
                    .buttonStyle(.plain)
                    if !group.others.isEmpty {
                        ScrollView(.horizontal) {
                            HStack(spacing: 6) {
                                ForEach(group.others) { listing in
                                    Button { choose(listing.symbol) } label: {
                                        HStack(spacing: 4) {
                                            Text(listing.symbol).font(.caption.weight(.semibold).monospaced())
                                            if !listing.marketLabel.isEmpty { Text(listing.marketLabel).font(.caption2).foregroundStyle(.secondary) }
                                            if let quote = board.quotes[listing.symbol] {
                                                Text(QuoteFormat.percent(quote.changePercent)).font(.caption2.weight(.semibold)).foregroundStyle(QuoteFormat.color(quote.changePercent))
                                            }
                                        }
                                        .padding(.horizontal, 10).padding(.vertical, 6)
                                        .background(.fill.tertiary, in: .capsule)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("\(listing.symbol), \(listing.marketLabel)")
                                }
                            }
                            .padding(.horizontal, 20)
                        }
                        .scrollIndicators(.hidden)
                        .padding(.bottom, 10)
                    }
                    Divider().padding(.leading, 20)
                }
                if !filers.isEmpty {
                    Text("13F filers")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 20)
                        .padding(.top, 18)
                        .padding(.bottom, 4)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(filers, id: \.self) { filer in
                        if let destination = filer.destination {
                            Button { choose(destination) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "building.2.fill")
                                        .font(.subheadline)
                                        .foregroundStyle(.indigo)
                                        .frame(width: 24)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(filer.label)
                                            .font(.body.weight(.semibold))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                        if let detail = filer.detail, !detail.isEmpty {
                                            Text(detail)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    Text(filer.value)
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.tertiary)
                                }
                                .padding(.horizontal, 20)
                                .frame(minHeight: 52)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            Divider().padding(.leading, 20)
                        }
                    }
                }
                // Only a finished search that found nothing gets a message; while it runs the list just fills in.
                if listings.isEmpty && filers.isEmpty && (matchesQuery == trimmed || searchFailed) && TerminalCommand.parse(trimmed) == nil {
                    VStack(alignment: .leading, spacing: 6) {
                        if !searchFailed {
                            Text("No matches for \u{201C}\(trimmed)\u{201D}").font(.subheadline.weight(.semibold))
                        }
                        Text("Press Search to open \(trimmed.uppercased()) as a symbol.")
                            .font(.subheadline).foregroundStyle(.secondary)
                        if searchFailed {
                            Button("Search again") { searchRetry += 1 }
                                .font(.subheadline).foregroundStyle(Color.wireAccent)
                                .buttonStyle(.borderless)
                                .padding(.top, 4)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                }
            }
            .animation(.easeOut(duration: 0.18), value: listings)
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .modifier(SearchSky(page: page))
    }

    /// This query's own results once they arrive; until then, matches from what the app already has on the device.
    private var shownMatches: [TickerMatch] {
        if matchesQuery == trimmed, !matches.isEmpty { return matches }
        return localMatches(for: trimmed)
    }

    /// Filers from the last lookup that still fit what is typed, so the section doesn't blink out between keystrokes.
    private var shownInstitutions: [DataPayload.Row] {
        guard trimmed.count >= 3 else { return [] }
        let q = trimmed.lowercased()
        return institutionMatches.filter { $0.label.lowercased().contains(q) }
    }

    private func remember(_ found: [TickerMatch]) {
        for match in found where seenMatches[match.symbol] == nil { seenMatches[match.symbol] = match }
    }

    /// Ranks listings already on the device: earlier search results and every quote the board holds (indices, movers, earnings names).
    private func localMatches(for text: String) -> [TickerMatch] {
        let q = text.lowercased()
        guard !q.isEmpty else { return [] }
        var pool = seenMatches
        for quote in board.quotes.values where pool[quote.symbol] == nil {
            pool[quote.symbol] = TickerMatch(symbol: quote.symbol, shortname: quote.name, longname: nil, quoteType: quote.type, exchDisp: quote.exchange)
        }
        let mine = Set(watchlist.symbols + recents)
        func rank(_ match: TickerMatch) -> Int? {
            let symbol = match.symbol.lowercased()
            let name = match.title.lowercased()
            let tier: Int
            if symbol == q { tier = 0 }
            else if symbol.hasPrefix(q) { tier = 1 }
            else if name.hasPrefix(q) || name.contains(" " + q) { tier = 2 }
            else { return nil }
            return tier * 2 + (mine.contains(match.symbol) ? 0 : 1)
        }
        return pool.values
            .compactMap { match in rank(match).map { (match, $0) } }
            .sorted { ($0.1, $0.0.symbol.count, $0.0.symbol) < ($1.1, $1.0.symbol.count, $1.0.symbol) }
            .prefix(12)
            .map(\.0)
    }

    /// The field is focused but empty: offer what the reader opened before, then the usual benchmarks.
    private var focusedSuggestions: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if !recents.isEmpty {
                    section("Recent", action: "Clear", perform: {
                        MarketRecents.clear()
                        withAnimation(.easeOut(duration: 0.2)) { recents = [] }
                    }) {
                        card { rowList(recents, removable: true) }
                    }
                }
                section("Popular") {
                    card { rowList(MarketRecents.popular) }
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 32)
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .modifier(SearchSky(page: page))
    }

    private var overview: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 28) {
                marketPulse
                if !recents.isEmpty { recentChips }
                watchlistSection
                movers
                section("Global & macro") { financeCards }
                earnings
                institutionsSection
                section("Data tools", action: "All \(TerminalFunction.all.count)", actionID: "explore-data-tools", perform: { searching = false; onSelect(TerminalExploreView.token) }) {
                    TerminalFunctionsRow(onSelect: choose)
                }
            }
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .scrollDisabled(detent == .peek)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .modifier(SearchSky(page: page))
    }

    /// Session state and the benchmarks, the same strip the Today tab leads with.
    private var marketPulse: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            VStack(alignment: .leading, spacing: 8) {
                Text(MarketStatusLine.status(at: context.date))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 20)
                MarketStatusLine(now: context.date, onQuote: choose)
                    .padding(.horizontal, 16)
            }
        }
    }

    private var recentChips: some View {
        section("Recent") {
            ScrollView(.horizontal) {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        ForEach(recents, id: \.self) { symbol in
                            Button { choose(symbol) } label: { RecentChip(symbol: symbol, quote: board.quotes[symbol]) }
                                .buttonStyle(.plain)
                                .contextMenu { removeRecent(symbol) }
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
        }
    }

    private func removeRecent(_ symbol: String) -> some View {
        Button("Remove from Recent", systemImage: "minus.circle", role: .destructive) {
            MarketRecents.remove(symbol)
            withAnimation(.easeOut(duration: 0.2)) { recents = MarketRecents.all }
        }
    }

    private var financeCards: some View {
        ScrollView(.horizontal) {
            LazyHStack(spacing: 10) {
                // The 10-year already leads the market strip above.
                ForEach([("BTC-USD", "BITCOIN")] + Self.financeSymbols.filter { $0.0 != "^TNX" }, id: \.0) { symbol, label in
                    Button { choose(symbol) } label: {
                        IndexCard(symbol: symbol, quote: board.quotes[symbol], spark: board.sparks[symbol], label: label)
                    }
                    .buttonStyle(PressSpringStyle())
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }

    private var sortedWatchlist: [String] {
        let order = Dictionary(watchlist.symbols.enumerated().map { ($1, $0) }, uniquingKeysWith: min)
        return watchlist.symbols.sorted { a, b in
            switch (board.quotes[a]?.changePercent, board.quotes[b]?.changePercent) {
            case let (x?, y?) where x != y: x > y
            case (_?, nil): true
            case (nil, _?): false
            default: order[a, default: 0] < order[b, default: 0]
            }
        }
    }

    private var watchlistSection: some View {
        let symbols = sortedWatchlist
        let more = symbols.count > Self.watchlistPreviewCount
        return section("Watchlist", action: more ? (showAllWatchlist ? "Show less" : "Show all \(symbols.count)") : nil, perform: {
            withAnimation(.easeOut(duration: 0.2)) { showAllWatchlist.toggle() }
        }) {
            card {
                if symbols.isEmpty {
                    Label("Star a quote to follow it here.", systemImage: "star")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                } else {
                    rowList(showAllWatchlist ? symbols : Array(symbols.prefix(Self.watchlistPreviewCount)))
                }
            }
        }
    }

    private func refreshScreeners() async {
        await screeners.preloadPinned()
    }

    private var moverPreset: ScreenerPreset? {
        let pinned = screeners.pinnedPresets
        return pinned.first { $0.id == moverID } ?? pinned.first
    }

    @ViewBuilder
    private var movers: some View {
        if let preset = moverPreset {
            let rows = Array(screeners.rows(preset).prefix(5))
            let waiting = rows.isEmpty
                && (screeners.state(preset) == .loading || (preset.isImpliedVolatility && screeners.volatilityProgress != nil))
            section("Movers", action: "Screeners", perform: { screenerPreset = preset }) {
                VStack(alignment: .leading, spacing: 12) {
                    moverPicker(selected: preset)
                    if !waiting { card { moverRows(preset, rows: rows) } }
                }
            }
        } else {
            section("Movers", action: "Screeners", perform: { screenerPreset = ScreenerPreset.all[0] }) {
                card {
                    Text("Pin a screener to see its leaders here.")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
            }
        }
    }

    private func moverPicker(selected: ScreenerPreset) -> some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        ForEach(screeners.pinnedPresets) { preset in
                            let on = preset.id == selected.id
                            Button {
                                withAnimation(.snappy(duration: 0.25)) {
                                    moverID = preset.id
                                    proxy.scrollTo(preset.id, anchor: .center)
                                }
                            } label: {
                                Text(preset.shortTitle)
                                    .font(.subheadline.weight(on ? .semibold : .regular))
                                    .foregroundStyle(on ? Color.primary : .secondary)
                                    .padding(.horizontal, 14)
                                    .frame(height: 36)
                                    .contentShape(.capsule)
                            }
                            .buttonStyle(.plain)
                            .glassEffect(on ? .regular.tint(Color.wireAccent.opacity(0.22)).interactive() : .regular.interactive(), in: .capsule)
                            .accessibilityAddTraits(on ? .isSelected : [])
                            .id(preset.id)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            .onAppear { proxy.scrollTo(selected.id, anchor: .center) }
        }
        .sensoryFeedback(.selection, trigger: moverID)
    }

    @ViewBuilder
    private func moverRows(_ preset: ScreenerPreset, rows: [ScreenerRow]) -> some View {
        let state = screeners.state(preset)
        if !rows.isEmpty {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                if index > 0 { Divider().padding(.leading, 44) }
                Button { choose(row.symbol) } label: { MoverRow(rank: index + 1, row: row, metric: preset.metric) }
                    .buttonStyle(.plain)
            }
            Divider().padding(.leading, 16)
            HStack(spacing: 8) {
                if state == .unavailable {
                    Text("Saved results").foregroundStyle(.secondary)
                    Button("Retry") { Task { await screeners.refresh(preset, force: true) } }
                        .foregroundStyle(Color.wireAccent)
                        .buttonStyle(.borderless)
                }
                Spacer()
                Button { screenerPreset = preset } label: {
                    HStack(spacing: 4) {
                        Text("See all")
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(Color.wireAccent)
                }
                .buttonStyle(.borderless)
            }
            .font(.subheadline)
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
        } else {
            HStack(spacing: 8) {
                Text(state == .loaded ? "Nothing to show right now" : "\(preset.title) unavailable")
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Try again") { Task { await screeners.refresh(preset, force: true) } }
                    .foregroundStyle(Color.wireAccent)
                    .buttonStyle(.borderless)
            }
            .font(.subheadline)
            .padding(16)
        }
    }

    private var institutionsSection: some View {
        let buying = institutionSide == "buying"
        let moves = buying ? institutional.buyingMoves : institutional.sellingMoves
        let quarter = buying ? institutional.buyingQuarter : institutional.sellingQuarter
        let state = buying ? institutional.buyingState : institutional.sellingState
        let followed = followedInstitutions.institutions
        let filers = followed.isEmpty ? InstitutionalDiscoveryStore.featuredManagers : followed
        return section("Institutions", action: "See all", perform: { choose(institutional.activityRoute(side: institutionSide).token) }) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    Picker("Institutional activity", selection: $institutionSide) {
                        Text("Buying").tag("buying")
                        Text("Selling").tag("selling")
                    }
                    .pickerStyle(.segmented)
                    .frame(maxWidth: 200)
                    Spacer(minLength: 0)
                    if let quarter, !quarter.isEmpty {
                        Text("\(quarter) filings").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 16)
                if !moves.isEmpty {
                    InstitutionalMoveRows(moves: Array(moves.prefix(10)), onSelect: choose)
                    if state == .unavailable {
                        HStack(spacing: 6) {
                            Text("Saved results")
                            Button("Retry") { Task { await institutional.refresh(side: institutionSide, force: true) } }.foregroundStyle(Color.wireAccent)
                        }
                        .font(.caption).foregroundStyle(.secondary).padding(.horizontal, 20)
                    }
                } else if state != .loading {
                    HStack(spacing: 8) {
                        Text(state == .loaded ? "Nothing to show" : "Institutional activity unavailable").foregroundStyle(.secondary)
                        Button("Try again") { Task { await institutional.refresh(side: institutionSide, force: true) } }
                            .foregroundStyle(Color.wireAccent)
                    }
                    .font(.subheadline)
                    .padding(.horizontal, 20)
                }
                HStack(alignment: .firstTextBaseline) {
                    Text(followed.isEmpty ? "Notable filers" : "Filers you follow")
                        .font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    Button("Search filers") { choose(DataRoute("sec/institution-search").token) }
                        .font(.subheadline).foregroundStyle(Color.wireAccent)
                        .buttonStyle(.borderless)
                }
                .padding(.horizontal, 20)
                .padding(.top, 6)
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 10) {
                        ForEach(filers) { manager in
                            Button { choose(manager.route.token) } label: {
                                InstitutionCard(manager: manager, followed: followedInstitutions.contains(manager.cik))
                            }
                            .buttonStyle(PressSpringStyle())
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .scrollIndicators(.hidden)
                .scrollClipDisabled()
            }
        }
    }

    @ViewBuilder
    private var earnings: some View {
        let symbols = Set(recents + watchlist.symbols + MarketBoard.earningsWatch)
        let upcoming = board.upcomingEarnings.filter { symbols.contains($0.symbol) }.prefix(5)
        if !upcoming.isEmpty {
            section("Upcoming earnings") {
                card {
                    ForEach(Array(upcoming.enumerated()), id: \.element.id) { index, quote in
                        if index > 0 { Divider().padding(.leading, 70) }
                        Button { choose(quote.symbol) } label: { EarningsRow(quote: quote) }
                            .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func rowList(_ symbols: [String], removable: Bool = false) -> some View {
        ForEach(Array(symbols.enumerated()), id: \.element) { index, symbol in
            if index > 0 { Divider().padding(.leading, 16) }
            if removable {
                row(symbol).contextMenu { removeRecent(symbol) }
            } else {
                row(symbol)
            }
        }
    }

    private func row(_ symbol: String) -> some View {
        let quote = board.quotes[symbol]
        return Button { choose(symbol) } label: {
            MarketRow(symbol: symbol, title: quote?.name ?? " ", tag: nil, quote: quote, spark: board.sparks[symbol], inset: 16)
        }
        .buttonStyle(.plain)
    }

    /// Rows grouped on the same glass as the Today tab's cards.
    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(spacing: 0) { content() }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity)
            .homeCard()
            .padding(.horizontal, 16)
    }

    /// Headed like the Today tab's sections (`HomeSectionHeader`), with an identifier on the action for UI tests.
    private func section<Content: View>(_ title: String, action: String? = nil, actionID: String? = nil, perform: @escaping () -> Void = {}, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.title3.weight(.bold)).accessibilityAddTraits(.isHeader)
                Spacer()
                if let action {
                    Button(action, action: perform)
                        .font(.subheadline)
                        .foregroundStyle(Color.wireAccent)
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier(actionID ?? "")
                }
            }
            .padding(.horizontal, 20)
            content()
        }
    }

    private func choose(_ symbol: String) {
        let trimmed = symbol.trimmingCharacters(in: .whitespacesAndNewlines)
        let symbol = trimmed.hasPrefix("data:") ? trimmed : trimmed.uppercased()
        guard !symbol.isEmpty else { return }
        if DataRoute(token: symbol) == nil {
            MarketRecents.add(symbol)
            recents = MarketRecents.all
        }
        searching = false
        onSelect(symbol)
    }
}

/// The Search tab's search field, read by the market page under it.
@Observable final class PageSearchState {
    static let shared = PageSearchState()
    var text = ""
    var presented = false
    private(set) var submissions = 0

    func submit() { submissions += 1 }
}

/// Market search as its own tab, opening quotes and data pages in the tab's own navigation stack.
struct MarketSearchTab: View {
    private enum Destination: Hashable { case explore }
    @State private var path = NavigationPath()
    @State private var search = PageSearchState.shared
    @State private var asking: AskContext?
    @State private var askPrompt = ""

    var body: some View {
        NavigationStack(path: $path) {
            MarketSearchSheet(detent: .constant(.large), page: true, onSelect: open, onAsk: { question in
                askPrompt = question
                asking = .markets
            })
            .equatable()
            .navigationTitle("Markets")
            .searchable(text: $search.text, isPresented: $search.presented, prompt: "Search markets")
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .onSubmit(of: .search) { search.submit() }
            .navigationDestination(for: MarketSymbol.self) { QuoteDetail(symbol: $0.id).id($0.id) }
            .navigationDestination(for: DataRoute.self) { DataScreen(route: $0).id($0.id) }
            .navigationDestination(for: Destination.self) { _ in TerminalExploreView { open($0) } }
            .sheet(item: $asking, onDismiss: { askPrompt = "" }) { AskSheet(context: $0, initialQuestion: askPrompt) }
        }
        .environment(\.feedStore, FeedStore.shared)
        .environment(\.openURL, OpenURLAction { InAppWeb.handle($0) })
        .scrollEdgeEffectStyle(.soft, for: .all)
        .asksAbout(.markets)
    }

    private func open(_ symbol: String) {
        if symbol == TerminalExploreView.token { path.append(Destination.explore) }
        else if let route = DataRoute(token: symbol) { path.append(route) }
        else { path.append(MarketSymbol(id: symbol)) }
    }
}

struct MarketRow: View {
    let symbol: String
    let title: String
    let tag: String?
    let quote: MarketQuote?
    let spark: Spark?
    var inset: CGFloat = 20
    /// Search results arrive before their quotes; leave the price column empty until then instead of showing dashes.
    var hidesMissingQuote = false

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title.trimmingCharacters(in: .whitespaces).isEmpty ? symbol : title)
                    .font(.body.weight(.semibold)).lineLimit(1)
                HStack(spacing: 6) {
                    Text(symbol).font(.caption.monospaced()).foregroundStyle(.secondary)
                    if let quote, quote.extendedLabel != nil {
                        Image(systemName: quote.extendedIcon)
                            .font(.caption2).foregroundStyle(.secondary)
                            .accessibilityLabel(quote.extendedDescription)
                    }
                    if let tag, !tag.isEmpty {
                        Text(tag).font(.caption2.weight(.medium)).foregroundStyle(.tertiary).lineLimit(1)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            SparkLine(spark: spark, fallbackUp: (quote?.changePercent ?? 0) >= 0)
                .frame(width: 54, height: 26)
            VStack(alignment: .trailing, spacing: 3) {
                Text(quote.map { QuoteFormat.price($0.price) } ?? "—")
                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                    .numericTextTransition(value: quote?.price)
                ChangeBadge(percent: quote?.changePercent)
            }
            .frame(minWidth: 76, alignment: .trailing)
            .opacity(hidesMissingQuote && quote == nil ? 0 : 1)
            .animation(.easeOut(duration: 0.2), value: quote == nil)
        }
        .padding(.horizontal, inset)
        .frame(minHeight: 50)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility)
    }

    private var accessibility: String {
        guard let quote else { return "\(symbol), \(title)" }
        return "\(symbol), \(title), \(quote.extendedLabel ?? "Regular"), \(QuoteFormat.price(quote.price)), \(QuoteFormat.percent(quote.changePercent))"
    }
}

struct ChangeBadge: View {
    let percent: Double?

    var body: some View {
        Text(percent.map(QuoteFormat.percent) ?? "—")
            .numericTextTransition(value: percent)
            .font(.caption.weight(.bold)).monospacedDigit()
            .foregroundStyle(percent == nil ? Color.secondary : .white)
            .padding(.horizontal, 7)
            .frame(minWidth: 64, minHeight: 20, alignment: .trailing)
            .background((percent.map(QuoteFormat.color) ?? .secondary).opacity(percent == nil || percent == 0 ? 0.18 : 0.9), in: .rect(cornerRadius: 6))
    }
}

struct SparkLine: View {
    let spark: Spark?
    var fallbackUp = true

    var body: some View {
        Canvas { context, size in
            guard let spark, let last = spark.points.last else { return }
            let values = spark.points + (spark.baseline.map { [$0] } ?? [])
            guard let low = values.min(), let high = values.max() else { return }
            let span = max(high - low, abs(high) * 0.0005, .ulpOfOne)
            let y = { (value: Double) in size.height - 1 - CGFloat((value - low) / span) * (size.height - 2) }
            let step = size.width / CGFloat(max(spark.points.count - 1, 1))
            if let baseline = spark.baseline {
                var line = Path()
                line.move(to: CGPoint(x: 0, y: y(baseline)))
                line.addLine(to: CGPoint(x: size.width, y: y(baseline)))
                context.stroke(line, with: .color(.secondary.opacity(0.4)), style: StrokeStyle(lineWidth: 0.75, dash: [2, 2]))
            }
            var path = Path()
            for (index, value) in spark.points.enumerated() {
                let point = CGPoint(x: CGFloat(index) * step, y: y(value))
                index == 0 ? path.move(to: point) : path.addLine(to: point)
            }
            let up = spark.baseline.map { last >= $0 } ?? fallbackUp
            context.stroke(path, with: .color(up ? .green : .red), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
        }
        .accessibilityHidden(true)
    }
}

struct IndexCard: View {
    let symbol: String
    let quote: MarketQuote?
    let spark: Spark?
    var label: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Text(label ?? symbol).font(.footnote.weight(.bold).monospaced()).lineLimit(1)
                    if let quote, quote.extendedLabel != nil {
                        Image(systemName: quote.extendedIcon)
                            .font(.caption2).foregroundStyle(.secondary)
                            .accessibilityLabel(quote.extendedDescription)
                    }
                }
                Text(quote?.name ?? " ").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
            SparkLine(spark: spark, fallbackUp: (quote?.changePercent ?? 0) >= 0).frame(height: 24)
            HStack(alignment: .firstTextBaseline) {
                Text(quote.map { QuoteFormat.price($0.price) } ?? "—").font(.subheadline.weight(.semibold))
                    .numericTextTransition(value: quote?.price)
                    .minimumScaleFactor(0.75)
                Spacer(minLength: 4)
                Text(quote.map { QuoteFormat.percent($0.changePercent) } ?? "")
                    .numericTextTransition(value: quote?.changePercent)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(QuoteFormat.color(quote?.changePercent ?? 0))
                    .fixedSize()
            }
            .monospacedDigit()
            .lineLimit(1)
        }
        .padding(12)
        .frame(width: 142, alignment: .leading)
        .contentShape(.rect(cornerRadius: 18))
        .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(.quaternary.opacity(0.6), lineWidth: 0.5) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(quote.map { "\(symbol), \($0.name), \(QuoteFormat.price($0.price)), \(QuoteFormat.percent($0.changePercent))" } ?? symbol)
    }
}

private struct EarningsRow: View {
    let quote: MarketQuote

    var body: some View {
        HStack(spacing: 14) {
            VStack(spacing: 0) {
                Text(quote.earnings?.formatted(.dateTime.month(.abbreviated)).uppercased() ?? "")
                    .font(.caption2.weight(.bold)).foregroundStyle(.red)
                Text(quote.earnings?.formatted(.dateTime.day()) ?? "")
                    .font(.title3.weight(.semibold)).monospacedDigit()
            }
            .frame(width: 40, height: 42)
            .background(.fill.tertiary, in: .rect(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 2) {
                Text(quote.symbol).font(.body.weight(.semibold).monospaced())
                Text(detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: 3) {
                Text(QuoteFormat.price(quote.price)).font(.subheadline.weight(.semibold)).monospacedDigit()
                    .numericTextTransition(value: quote.price)
                ChangeBadge(percent: quote.changePercent)
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 60)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(quote.name) reports \(detail)")
    }

    private var detail: String {
        guard let date = quote.earnings else { return quote.name }
        let days = Calendar.current.dateComponents([.day], from: Calendar.current.startOfDay(for: .now), to: Calendar.current.startOfDay(for: date)).day ?? 0
        let when = days == 0 ? "Today" : days == 1 ? "Tomorrow" : "In \(days) days"
        return [when, quote.earningsTiming ?? (quote.earningsEstimated ? "Estimated" : nil)].compactMap { $0 }.joined(separator: " · ")
    }
}

struct InstitutionalMove: Identifiable, Hashable {
    let symbol: String
    let company: String?
    let amount: String
    let buying: Bool
    let who: String
    let badge: String?

    var id: String { "\(buying ? "b" : "s")-\(symbol)" }
}

private struct InstitutionalMoveRows: View {
    let moves: [InstitutionalMove]
    let onSelect: (String) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            LazyHGrid(rows: [GridItem(.fixed(54), spacing: 8), GridItem(.fixed(54), spacing: 8)], spacing: 8) {
                ForEach(moves) { move in
                    Button { onSelect(move.symbol) } label: { InstitutionalMoveCard(move: move) }
                        .buttonStyle(PressSpringStyle())
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
        .frame(height: 116)
    }
}

private struct InstitutionalMoveCard: View {
    let move: InstitutionalMove

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(move.symbol)
                    .font(.footnote.weight(.bold).monospaced())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .fixedSize()
                if let company = move.company {
                    Text(company)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(move.amount)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(move.buying ? Color.green : .orange)
                    .lineLimit(1)
                    .fixedSize()
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(move.who)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let badge = move.badge {
                    Text(badge)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
        }
        .monospacedDigit()
        .padding(.horizontal, 12)
        .frame(width: 220, height: 54)
        .contentShape(.rect(cornerRadius: 15))
        .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 15))
        .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(.quaternary.opacity(0.6), lineWidth: 0.5) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }

    private var accessibilityText: String {
        var parts = [move.symbol]
        if let company = move.company { parts.append(company) }
        parts.append(move.amount)
        parts.append(move.who)
        if let badge = move.badge { parts.append(badge) }
        return parts.joined(separator: ", ")
    }
}

@Observable final class InstitutionalDiscoveryStore {
    static let shared = InstitutionalDiscoveryStore()
    static let featuredManagers: [FollowedInstitution] = [
        FollowedInstitution(cik: "0001067983", name: "Berkshire Hathaway"),
        FollowedInstitution(cik: "0001336528", name: "Pershing Square"),
        FollowedInstitution(cik: "0001536411", name: "Duquesne Family Office"),
        FollowedInstitution(cik: "0001135730", name: "Coatue Management"),
        FollowedInstitution(cik: "0001656456", name: "Appaloosa"),
    ]

    private(set) var buyingMoves: [InstitutionalMove] = []
    private(set) var sellingMoves: [InstitutionalMove] = []
    private(set) var buyingQuarter: String?
    private(set) var sellingQuarter: String?
    private(set) var buyingState: MarketLoadState = .loading
    private(set) var sellingState: MarketLoadState = .loading
    @ObservationIgnored private var refreshedAt: [String: Date] = [:]
    @ObservationIgnored private var inflight: Set<String> = []
    private let ttl: TimeInterval = 30 * 60

    private init() {
        Task { [weak self] in
            await self?.restoreCached()
        }
    }

    private func apiClient() -> NewswireAPI? {
        let server = FeedStore.resolvedServerURL()
        guard let url = NewswireAPI.validatedURL(server) else { return nil }
        return NewswireAPI(baseURL: url)
    }

    func activityRoute(side: String) -> DataRoute {
        let followed = FollowedInstitutionStore.shared.institutions
        var items: [String: String] = ["side": side]
        if followed.count >= 3 {
            items["managers"] = followed.prefix(15).map(\.cik).joined(separator: ",")
        }
        return DataRoute("sec/institutional-activity", items)
    }

    private func restoreCached() async {
        async let buyCached = DataCache.load(activityRoute(side: "buying"))
        async let sellCached = DataCache.load(activityRoute(side: "selling"))
        let (buy, sell) = await (buyCached, sellCached)
        for (side, cached) in [("buying", buy), ("selling", sell)] {
            if let cached {
                let parsed = Self.parseActivity(cached.payload, buying: side == "buying")
                if !parsed.moves.isEmpty {
                    apply(moves: parsed.moves, quarter: parsed.quarter, state: .loaded, side: side)
                }
            }
        }
    }

    func refreshIfNeeded() async {
        async let buy: Void = refresh(side: "buying", force: false)
        async let sell: Void = refresh(side: "selling", force: false)
        _ = await (buy, sell)
    }

    func refresh(side: String, force: Bool) async {
        if !force, let last = refreshedAt[side], Date().timeIntervalSince(last) < ttl { return }
        guard !inflight.contains(side) else { return }
        guard let api = apiClient() else {
            apply(moves: currentMoves(for: side), quarter: currentQuarter(for: side), state: .unavailable, side: side)
            return
        }
        inflight.insert(side)
        defer { inflight.remove(side) }
        if currentMoves(for: side).isEmpty {
            apply(moves: [], quarter: currentQuarter(for: side), state: .loading, side: side)
        }
        let route = activityRoute(side: side)
        do {
            let payload = try await api.data(route)
            guard !Task.isCancelled else { return }
            let parsed = Self.parseActivity(payload, buying: side == "buying")
            refreshedAt[side] = .now
            apply(moves: parsed.moves, quarter: parsed.quarter, state: .loaded, side: side)
        } catch {
            guard !Task.isCancelled else { return }
            apply(moves: currentMoves(for: side), quarter: currentQuarter(for: side), state: .unavailable, side: side)
        }
    }

    func searchManagers(_ query: String) async -> [DataPayload.Row] {
        guard let api = apiClient() else { return [] }
        let route = DataRoute("sec/institution-search", ["q": query, "limit": "4"])
        if let cached = DataCache.peek(route), cached.age < 300 {
            return cached.payload.sections.first?.rows.filter { $0.destination != nil } ?? []
        }
        do {
            let payload = try await api.data(route)
            return payload.sections.first?.rows.filter { $0.destination != nil } ?? []
        } catch {
            return []
        }
    }

    private func currentMoves(for side: String) -> [InstitutionalMove] {
        side == "selling" ? sellingMoves : buyingMoves
    }

    private func currentQuarter(for side: String) -> String? {
        side == "selling" ? sellingQuarter : buyingQuarter
    }

    private func apply(moves: [InstitutionalMove], quarter: String?, state: MarketLoadState, side: String) {
        if side == "selling" {
            sellingMoves = moves
            sellingQuarter = quarter
            sellingState = state
        } else {
            buyingMoves = moves
            buyingQuarter = quarter
            buyingState = state
        }
    }

    private static func parseActivity(_ payload: DataPayload, buying: Bool) -> (moves: [InstitutionalMove], quarter: String?) {
        let quarter = payload.title.components(separatedBy: " · ").last.flatMap { part in
            part.hasPrefix("Q") ? part : nil
        }
        let consensus = payload.sections.first { $0.title.localizedCaseInsensitiveContains("consensus") }?.rows ?? []
        let single = payload.sections.first { $0.title.localizedCaseInsensitiveContains("single-filer") }?.rows ?? []
        var seen = Set<String>()
        var result: [InstitutionalMove] = []
        for row in consensus + single {
            let symbol = (row.symbol ?? row.label).trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            guard !symbol.isEmpty, seen.insert(symbol).inserted else { continue }
            let parts = (row.detail ?? "").components(separatedBy: " · ")
            let company = parts.first.map { DataText.name($0) }.flatMap { $0.isEmpty ? nil : $0 }
            let rawManagers = parts.count > 1 ? parts[1] : ""
            // Strip parenthetical dollar amounts in compact cards so multiple manager names stay readable.
            let who = rawManagers
                .replacingOccurrences(of: #"\s*\([^)]*\)"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let badge: String? = row.changeLabel.map { raw in
                let first = raw.components(separatedBy: " · ").first ?? raw
                switch first.uppercased() {
                case "NEW": return "New"
                case "EXITED": return "Exited"
                default: return first.lowercased()
                }
            }
            result.append(InstitutionalMove(
                symbol: symbol,
                company: company,
                amount: row.value,
                buying: buying,
                who: who.isEmpty ? "13F filer" : who,
                badge: badge
            ))
            if result.count >= 12 { break }
        }
        return (result, quarter)
    }
}

private struct InstitutionCard: View {
    let manager: FollowedInstitution
    let followed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "building.2.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.indigo)
                Spacer(minLength: 4)
                if followed {
                    Image(systemName: "star.fill")
                        .font(.caption2)
                        .foregroundStyle(.yellow)
                } else {
                    Text("13F")
                        .font(.caption2.weight(.bold).monospaced())
                        .foregroundStyle(.secondary)
                }
            }
            Text(manager.name)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.primary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(followed ? "Followed · 13F" : "Quarterly 13F")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(12)
        .frame(width: 156, height: 92, alignment: .topLeading)
        .contentShape(.rect(cornerRadius: 18))
        .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(.quaternary.opacity(0.6), lineWidth: 0.5) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(manager.name), \(followed ? "followed " : "")13F institutional filer")
    }
}


private extension ScreenerPreset {
    /// Fits the Movers switcher; the full title stays on the screener page.
    var shortTitle: String {
        switch id {
        case "iv": "Volatility"
        case "gainers": "Gainers"
        case "losers": "Losers"
        case "active": "Most active"
        case "unusual": "Unusual volume"
        case "futures": "Futures"
        case "smallcap": "Small caps"
        case "megacap": "Mega caps"
        default: title
        }
    }
}

private struct RecentChip: View {
    let symbol: String
    let quote: MarketQuote?

    var body: some View {
        HStack(spacing: 6) {
            Text(symbol.replacingOccurrences(of: "=F", with: "").replacingOccurrences(of: "-USD", with: ""))
                .font(.subheadline.weight(.semibold).monospaced())
                .foregroundStyle(.primary)
            if let quote {
                Text(QuoteFormat.percent(quote.changePercent))
                    .font(.subheadline.weight(.medium)).monospacedDigit()
                    .foregroundStyle(QuoteFormat.color(quote.changePercent))
                    .numericTextTransition(value: quote.changePercent)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 14)
        .frame(height: 38)
        .contentShape(.capsule)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(quote.map { "\(symbol), \(QuoteFormat.percent($0.changePercent))" } ?? symbol)
    }
}

private struct MoverRow: View {
    let rank: Int
    let row: ScreenerRow
    let metric: ScreenerMetric

    private var subtitle: String {
        let name = row.name.trimmingCharacters(in: .whitespaces)
        let detail = row.metric(metric).map { "\(metric.header) \($0)" }
        return [name.isEmpty ? nil : name, detail].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 12) {
            Text("\(rank)")
                .font(.footnote.weight(.semibold)).monospacedDigit()
                .foregroundStyle(.tertiary)
                .frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.label).font(.body.weight(.semibold).monospaced()).lineLimit(1)
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: 3) {
                Text(QuoteFormat.price(row.price))
                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                ChangeBadge(percent: row.changePercent)
            }
            .frame(minWidth: 76, alignment: .trailing)
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 56)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(rank), \(row.label), \(subtitle), \(QuoteFormat.price(row.price)), \(QuoteFormat.percent(row.changePercent))")
    }
}

extension MarketRecents {
    static func clear() {
        UserDefaults.standard.removeObject(forKey: "marketRecents")
    }
}
