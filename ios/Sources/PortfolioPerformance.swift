import Charts
import SwiftUI

nonisolated struct PerformancePoint: Codable, Identifiable, Hashable, Sendable {
    let id: Int
    let date: Date
    let value: Double
    var gain: Double?
    var rate: Double?
}

nonisolated struct PerformanceSeries: Codable, Sendable {
    let points: [PerformancePoint]
    let baseline: Double
    var transactionBased = false
    var estimatedFromHoldings = false
    var last: Double { points.last?.value ?? baseline }
    var change: Double { points.last?.gain ?? (last - baseline) }
    var percent: Double? { transactionBased ? points.last?.rate : (baseline > 0 ? change / baseline : nil) }
    func change(at point: PerformancePoint) -> Double { point.gain ?? (point.value - baseline) }
    func percent(at point: PerformancePoint) -> Double? { transactionBased ? point.rate : (baseline > 0 ? change(at: point) / baseline : nil) }
}

@Observable final class PortfolioPerformance {
    static let shared = PortfolioPerformance()
    static let ranges: [ChartRange] = [.day, .week, .month, .sixMonths, .ytd, .year]

    var range = ChartRange(rawValue: UserDefaults.standard.string(forKey: "portfolioRange") ?? "") ?? .day {
        didSet { UserDefaults.standard.set(range.rawValue, forKey: "portfolioRange") }
    }
    private(set) var series: [ChartRange: PerformanceSeries] = [:]
    private(set) var recorded: [ChartRange: [PerformancePoint]] = [:]
    private var fetchedAt: [ChartRange: Date] = [:]
    private var signature: Data?
    private(set) var errors: [ChartRange: String] = [:]
    private let publishesWidgets: Bool
    @ObservationIgnored private var inFlightRanges: Set<ChartRange> = []

    init(publishesWidgets: Bool = true) {
        self.publishesWidgets = publishesWidgets
        if publishesWidgets {
            Task { [weak self] in
                await self?.restoreCached()
            }
        }
    }

    private func restoreCached() async {
        guard series.isEmpty else { return }
        let cached = await Task.detached(priority: .utility) {
            DiskCache.load(namespace: "portfolio-performance", key: "series", as: SavedPerformance.self)
        }.value?.value
        guard let cached, series.isEmpty else { return }
        signature = cached.signature
        for (raw, value) in cached.series {
            if let r = ChartRange(rawValue: raw) { series[r] = value }
        }
        for (raw, stamp) in cached.fetchedAt {
            if let r = ChartRange(rawValue: raw) { fetchedAt[r] = stamp }
        }
    }

    #if DEBUG
    func previewFailure(_ range: ChartRange, message: String) {
        series[range] = nil
        errors[range] = message
    }

    func preview(_ range: ChartRange, series: PerformanceSeries) {
        self.series[range] = series
    }
    #endif

    nonisolated private struct SavedPerformance: Codable, Sendable {
        let signature: Data
        let series: [String: PerformanceSeries]
        let fetchedAt: [String: Date]
    }

    private nonisolated static func contentSignature(for snapshot: PortfolioSnapshot) -> Data? {
        var normalized = snapshot
        normalized.updated = nil
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(normalized)
    }

    func refresh(_ snapshot: PortfolioSnapshot) async {
        let key = await Task.detached(priority: .userInitiated) {
            Self.contentSignature(for: snapshot)
        }.value
        guard !Task.isCancelled else { return }
        var changed = key != signature
        if changed {
            signature = key
            series = [:]
            recorded = [:]
            errors = [:]
            fetchedAt = [:]
            inFlightRanges.removeAll()
            if publishesWidgets, let key, let cached = await Task.detached(priority: .utility, operation: {
                DiskCache.load(namespace: "portfolio-performance", key: "series", as: SavedPerformance.self)
            }).value?.value, cached.signature == key {
                for (raw, value) in cached.series {
                    if let r = ChartRange(rawValue: raw) { series[r] = value }
                }
                for (raw, stamp) in cached.fetchedAt {
                    if let r = ChartRange(rawValue: raw) { fetchedAt[r] = stamp }
                }
            }
        }
        let now = Date.now
        let ttl: TimeInterval = MarketClock.is24HourTrading(now) ? 300 : 1800
        let sessionStart = MarketClock.tradingDayStart(for: now)
        let wantedRanges = Array(Set([ChartRange.day, range])).filter { wanted in
            if inFlightRanges.contains(wanted) { return false }
            if let stamp = fetchedAt[wanted] {
                if wanted == .day, stamp < sessionStart { return true }
                if now.timeIntervalSince(stamp) < ttl { return false }
            }
            return true
        }
        guard !wantedRanges.isEmpty else {
            if changed && publishesWidgets { WidgetFeed.publish(snapshot, day: series[.day]) }
            return
        }
        inFlightRanges.formUnion(wantedRanges)
        defer { inFlightRanges.subtract(wantedRanges) }
        var updatedDisk = false
        let results = await withTaskGroup(of: (ChartRange, [PerformancePoint], Result<PerformanceSeries, Error>).self) { group in
            for wanted in wantedRanges {
                group.addTask {
                    async let observations = PortfolioBalanceHistory.points(snapshot: snapshot, range: wanted)
                    let built: Result<PerformanceSeries, Error>
                    do { built = .success(try await Self.build(snapshot: snapshot, range: wanted)) }
                    catch { built = .failure(error) }
                    return (wanted, await observations, built)
                }
            }
            var collected: [(ChartRange, [PerformancePoint], Result<PerformanceSeries, Error>)] = []
            for await item in group { collected.append(item) }
            return collected
        }
        guard key == signature else { return }
        for (wanted, observations, built) in results {
            recorded[wanted] = observations
            switch built {
            case .success(let value):
                series[wanted] = value
                errors[wanted] = nil
                fetchedAt[wanted] = .now
                updatedDisk = true
            case .failure(let error):
                if series[wanted] == nil { errors[wanted] = error.localizedDescription }
            }
            if wanted == .day { changed = true }
        }
        if publishesWidgets, updatedDisk, let key {
            let encodedSeries = Dictionary(uniqueKeysWithValues: series.map { ($0.key.rawValue, $0.value) })
            let encodedStamps = Dictionary(uniqueKeysWithValues: fetchedAt.map { ($0.key.rawValue, $0.value) })
            let payload = SavedPerformance(signature: key, series: encodedSeries, fetchedAt: encodedStamps)
            DiskCache.save(namespace: "portfolio-performance", key: "series", value: payload)
        }
        if changed && publishesWidgets { WidgetFeed.publish(snapshot, day: series[.day]) }
    }

    @concurrent private static func build(snapshot: PortfolioSnapshot, range: ChartRange) async throws -> PerformanceSeries {
        do {
            return try await buildExact(snapshot: snapshot, range: range)
        } catch {
            if range == .day, let live = await estimateIntraday(snapshot: snapshot) { return live }
            if let estimate = await estimateFromHoldings(snapshot: snapshot, range: range) { return estimate }
            throw error
        }
    }

    // Today's value from live prices: each stock (or the ETF tracking a plan fund) scales its synced value by its intraday move,
    // and each option is repriced with the same model the stock page uses at the underlying's price at that time. Cash and anything
    // that can't be priced stay at the synced value, so this is an estimate and is flagged as one. If a stock's prices can't be
    // fetched the series is unavailable rather than drawn from the rest.
    private static func estimateIntraday(snapshot: PortfolioSnapshot) async -> PerformanceSeries? {
        func ticker(_ value: String) -> String { value.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased() }
        let stocks = snapshot.positions.filter { $0.option == nil && $0.value?.isFinite == true && $0.quantity.isFinite && $0.quantity != 0 }
        let options = snapshot.positions.filter { ($0.option?.daysLeft ?? -1) >= 0 && $0.value?.isFinite == true }
        guard !stocks.isEmpty || !options.isEmpty else { return nil }
        let symbols = Set(stocks.map { $0.proxySymbol ?? ticker($0.symbol) } + options.map { ticker($0.symbol) })
        async let fetchedQuotes = withTaskGroup(of: (String, OptionQuote?).self) { group in
            for position in options {
                group.addTask { (position.id, try? await OptionChain.quote(symbol: ticker(position.symbol), option: position.option!)) }
            }
            var found: [String: OptionQuote] = [:]
            for await (id, quote) in group { if let quote { found[id] = quote } }
            return found
        }
        async let nightBars = Overnight.bars(symbols)
        let charts = await withTaskGroup(of: (String, MarketChart?).self) { group in
            for symbol in symbols { group.addTask { (symbol, try? await MarketClient.chart(symbol, range: .day)) } }
            var found: [String: MarketChart] = [:]
            for await (symbol, chart) in group { if let chart { found[symbol] = chart } }
            return found
        }
        let quotes = await fetchedQuotes
        let night = await nightBars
        guard charts.count == symbols.count else { return nil }
        guard let grid = charts.values.map(\.points).max(by: { $0.count < $1.count }), grid.count > 2 else { return nil }
        // The line runs from 8:00 PM ET the evening before (when overnight trading opens) through the latest trade.
        let nightDates = night.values.flatMap { $0.map(\.date) }
        guard let latestTrade = (nightDates + grid.map(\.date)).max() else { return nil }
        let sessionStart = MarketClock.tradingDayStart(for: latestTrade)
        let outsideGrid = nightDates.filter { $0 < grid[0].date || $0 > grid[grid.count - 1].date }
        let times = Set(grid.map(\.date) + outsideGrid).filter { $0 >= sessionStart }.sorted()
        let tracks = Dictionary(uniqueKeysWithValues: charts.map { symbol, chart in
            let regular = chart.points.map { (date: $0.date, close: $0.close) }
            let extra = (night[symbol] ?? []).filter { bar in
                guard let first = regular.first?.date, let last = regular.last?.date else { return true }
                return bar.date < first || bar.date > last
            }
            return (symbol, (regular + extra).sorted { $0.date < $1.date })
        })
        // Before pre-market opens for the new trading day, the chart source still describes the previous one, so its price is the prior close.
        func previousClose(_ symbol: String) -> Double? {
            guard let chart = charts[symbol] else { return nil }
            if let last = chart.points.last?.date, last <= sessionStart { return chart.price }
            return chart.previousClose
        }

        struct PricedOption { let position: Position; let detail: OptionDetail; let model: OptionEstimate?; let underlying: String }
        let priced = options.map { position in
            PricedOption(position: position, detail: position.option!, model: quotes[position.id].flatMap { OptionEstimate(quote: $0, option: position.option!) }, underlying: ticker(position.symbol))
        }
        // A holding that hasn't traded yet that day is still at its previous close; it must not cut the line short.
        func close(_ symbol: String, at date: Date) -> Double? {
            tracks[symbol]?.last(where: { $0.date <= date })?.close ?? previousClose(symbol)
        }
        func latest(_ symbol: String) -> Double? { tracks[symbol]?.last?.close ?? charts[symbol]?.price }
        let stockValue = stocks.compactMap(\.value).reduce(0, +)
        let optionValue = options.compactMap(\.value).reduce(0, +)
        let fixed = snapshot.totalValue - stockValue - optionValue

        func total(at date: Date, prior: Bool) -> Double? {
            var sum = fixed
            for position in stocks {
                let symbol = position.proxySymbol ?? ticker(position.symbol)
                guard let price = prior ? previousClose(symbol) : close(symbol, at: date), let last = latest(symbol), last > 0, price > 0 else { return nil }
                if prior, let basis = IntradayPositionBasis.resolve(for: position, in: snapshot, now: latestTrade) {
                    let todayBase = basis.todayCost ?? (basis.todayQuantity / position.quantity) * (position.value ?? 0)
                    sum += (basis.priorQuantity / position.quantity) * (position.value ?? 0) * price / last + todayBase
                } else {
                    sum += (position.value ?? 0) * price / last
                }
            }
            for option in priced {
                let multiplier = 100 * option.detail.contracts
                guard let model = option.model else { sum += option.position.value ?? 0; continue }
                // The starting value is the contract's last trade, the same baseline its row's "since last trade" move uses.
                if prior {
                    if let basis = IntradayPositionBasis.resolve(for: option.position, in: snapshot, now: latestTrade) {
                        let currentValue = latest(option.underlying).map { model.perShare(at: $0) * multiplier } ?? (option.position.value ?? 0)
                        let todayBase = basis.todayCost ?? (option.detail.contracts != 0 ? currentValue * (basis.todayQuantity / option.detail.contracts) : 0)
                        if abs(basis.priorQuantity) <= 1e-9 {
                            sum += todayBase
                        } else {
                            let prevShare = model.quote.change.flatMap { PositionMoversCard.sessionChange(model.quote, now: latestTrade) != nil ? model.quote.last - $0 : nil }
                                ?? (model.quote.last > 0 ? model.quote.last : model.quote.mark)
                            sum += basis.priorQuantity * 100 * prevShare + todayBase
                        }
                    } else {
                        sum += model.quote.last > 0 ? model.quote.last * multiplier : model.quote.mark * multiplier
                    }
                    continue
                }
                guard let spot = close(option.underlying, at: date), spot > 0 else { return nil }
                // Priced as of now, like the holdings rows, so the line follows the stock's moves rather than a model time decay
                // drawn across the day, and its last point equals the value shown for the contract.
                sum += model.perShare(at: spot) * multiplier
            }
            return sum.isFinite ? sum : nil
        }
        guard !times.isEmpty, let baseline = total(at: times[0], prior: true) else { return nil }
        var values: [(Date, Double)] = []
        for time in times { if let value = total(at: time, prior: false) { values.append((time, value)) } }
        if values.count == 1, values[0].0 > sessionStart {
            values.insert((sessionStart, baseline), at: 0)
        }
        guard values.count > 1 else { return nil }
        let points = values.enumerated().map { PerformancePoint(id: $0.offset, date: $0.element.0, value: $0.element.1) }
        return PerformanceSeries(points: points, baseline: baseline, estimatedFromHoldings: true)
    }

    // Values today's non-option holdings at past prices; ignores trades, deposits and options, so it is flagged as an estimate.
    // Plan funds (401(k) collective trusts) have no market history of their own, so they follow the ETF that tracks their index:
    // today's value scaled by that ETF's move since the day. A fund no ETF tracks leaves the estimate unavailable, not guessed.
    private static func estimateFromHoldings(snapshot: PortfolioSnapshot, range: ChartRange) async -> PerformanceSeries? {
        let start = PortfolioLedger.start(for: range, at: .now)
        let held = snapshot.positions.filter { $0.option == nil && $0.value?.isFinite == true && $0.quantity.isFinite && $0.quantity != 0 }
        struct Holding { let history: String; let quantity: Double; let value: Double; let tracksProxy: Bool }
        let holdings = held.map { position in
            Holding(history: position.proxySymbol ?? position.symbol, quantity: position.quantity, value: position.value ?? 0, tracksProxy: position.proxySymbol != nil)
        }
        guard !holdings.isEmpty else { return nil }
        let symbols = Set(holdings.map(\.history))
        let heldValue = held.compactMap(\.value).reduce(0, +)
        let total = snapshot.totalValue
        let fixed = total - heldValue
        let tracks = await withTaskGroup(of: (String, [HistoryPoint]?).self) { group in
            for symbol in symbols {
                group.addTask { (symbol, try? await MarketClient.portfolioHistory(symbol, from: start.addingTimeInterval(-7 * 86400))) }
            }
            var found: [String: [HistoryPoint]] = [:]
            for await (symbol, points) in group { if let points { found[symbol] = points.sorted { $0.date < $1.date } } }
            return found
        }
        guard tracks.count == symbols.count else { return nil }
        let calendar = PortfolioLedger.calendar
        let end = calendar.startOfDay(for: .now)
        var days = Set(tracks.values.flatMap { $0.map { calendar.startOfDay(for: $0.date) } }.filter { $0 >= start && $0 <= end })
        days.insert(start)
        var values: [(Date, Double)] = []
        for day in days.sorted() {
            var sum = fixed
            var complete = true
            for holding in holdings {
                guard let price = tracks[holding.history]?.last(where: { calendar.startOfDay(for: $0.date) <= day }),
                      day.timeIntervalSince(calendar.startOfDay(for: price.date)) < 7 * 86400,
                      price.close.isFinite, price.close > 0 else { complete = false; break }
                if holding.tracksProxy {
                    guard let latest = tracks[holding.history]?.last?.close, latest.isFinite, latest > 0 else { complete = false; break }
                    sum += holding.value * price.close / latest
                } else {
                    sum += holding.quantity * price.close
                }
            }
            if complete, sum.isFinite { values.append((day, day == end ? total : sum)) }
        }
        guard values.count > 1 else { return nil }
        let points = values.enumerated().map { PerformancePoint(id: $0.offset, date: $0.element.0, value: $0.element.1) }
        return PerformanceSeries(points: points, baseline: points[0].value, estimatedFromHoldings: true)
    }

    private static func buildExact(snapshot: PortfolioSnapshot, range: ChartRange) async throws -> PerformanceSeries {
        let ledger = try PortfolioLedger(snapshot: snapshot, start: PortfolioLedger.start(for: range, at: .now))
        if let limitation = ledger.limitation { throw PortfolioHistoryError.unavailable(limitation) }
        let prices = try await withThrowingTaskGroup(of: (String, [HistoryPoint]).self) { group in
            for symbol in ledger.symbols {
                group.addTask { (symbol, try await MarketClient.portfolioHistory(symbol, from: ledger.start.addingTimeInterval(-7 * 86400))) }
            }
            var found: [String: [HistoryPoint]] = [:]
            for try await (symbol, points) in group { found[symbol] = points }
            return found
        }
        return try ledger.build(prices: prices)
    }
}

struct PortfolioCard: View {
    var compact = false
    let expanded: Bool
    let setExpanded: (Bool) -> Void
    let open: () -> Void
    @State private var store = PortfolioStore.shared
    @State private var performance = PortfolioPerformance.shared
    @State private var scrub = PerformanceScrub()
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var connected: Bool { !store.snapshot.positions.isEmpty || !(store.snapshot.accountBalances ?? []).isEmpty }
    private var shown: ChartRange { expanded ? performance.range : .day }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !compact {
                HomeSectionHeader("Portfolio", action: connected ? "Details" : nil, perform: open)
                    .transition(.cardSwap)
            }
            ZStack(alignment: .topLeading) {
                if compact { compactBody.transition(.cardSwap) } else { fullBody.transition(.cardSwap) }
            }
            .frame(maxWidth: .infinity, maxHeight: compact ? .infinity : nil, alignment: .topLeading)
            .clipShape(.rect(cornerRadius: 24, style: .continuous))
            .homeCard()
        }
        .task(id: phase == .active) {
            guard phase == .active else { return }
            if store.credentials.isComplete, !store.activeItems.isEmpty,
               ((store.snapshot.updated ?? .distantPast).timeIntervalSinceNow < -1800 || store.snapshot.histories?.contains(where: { $0.version != 1 }) != false) {
                await store.sync()
            }
            while !Task.isCancelled {
                await performance.refresh(store.snapshot)
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        .onChange(of: performance.range) { scrub.point = nil }
        .onChange(of: store.snapshot.updated) { scrub.point = nil }
        .task(id: performance.range) { await performance.refresh(store.snapshot) }
        .task(id: store.snapshot.updated) { await performance.refresh(store.snapshot) }
        .task(id: store.snapshot.failedItemIDs) { await performance.refresh(store.snapshot) }
    }

    private var compactBody: some View {
        let today = performance.series[.day]
        return Button {
            if connected {
                setExpanded(true)
            } else { open() }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                Text("Portfolio").font(.headline)
                if connected {
                    if store.snapshot.itemIDs.contains(where: { store.snapshot.isStale($0) }) {
                        Text("Not fully synced").font(.caption2).foregroundStyle(.orange)
                    }
                    Text(Money.text(today?.last ?? store.snapshot.totalValue))
                        .font(.system(.title3, design: .rounded).weight(.bold).monospacedDigit())
                        .lineLimit(1).minimumScaleFactor(0.6)
                        .numericTextTransition(value: today?.last ?? store.snapshot.totalValue)
                    if let today {
                        HStack(spacing: 4) {
                            Text(today.percent.map(Money.percent) ?? "—").foregroundStyle(Money.tint(today.change))
                                .numericTextTransition(value: today.percent)
                            Text("Today").foregroundStyle(.secondary)
                        }
                        .font(.caption.weight(.semibold).monospacedDigit())
                    }
                    Spacer(minLength: 0)
                    chart
                } else {
                    Text(store.credentials.isComplete ? "Connect a brokerage to see performance." : "Add Plaid keys to see performance.")
                        .font(.caption).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint(connected ? "Shows performance ranges" : "Opens portfolio")
    }

    private var fullBody: some View {
            Group {
                if connected {
                    VStack(alignment: .leading, spacing: 12) {
                        PortfolioCardSummary(store: store, performance: performance, shown: shown, scrub: scrub)
                        chart
                        if expanded {
                            rangePicker.transition(.opacity)
                        }
                    }
                    .padding(16)
                    .contentShape(.rect)
                    .onTapGesture {
                        setExpanded(!expanded)
                    }
                    .accessibilityAddTraits(.isButton)
                    .accessibilityHint(expanded ? "Hides time ranges" : "Shows time ranges")
                } else {
                    Button(action: open) {
                        Text(store.credentials.isComplete ? "Connect a brokerage to see performance." : "Add your Plaid keys to see performance.")
                            .font(.subheadline).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                            .padding(.horizontal, 16)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
    }

    @ViewBuilder
    private var chart: some View {
        let current = performance.series[shown]
        let points = current?.points ?? performance.recorded[shown] ?? []
        if points.count > 1 {
            let tint = current.map { Money.tint($0.change) } ?? Color.wireAccent
            let values = points.map(\.value) + (current.map { [$0.baseline] } ?? [])
            let low = values.min() ?? 0, high = values.max() ?? 1
            let pad = max((high - low) * 0.08, 0.01)
            Chart {
                ForEach(points) { point in
                    AreaMark(x: .value("Time", point.id), yStart: .value("Low", low - pad), yEnd: .value("Value", point.value))
                        .foregroundStyle(LinearGradient(colors: [tint.opacity(0.28), tint.opacity(0)], startPoint: .top, endPoint: .bottom))
                    LineMark(x: .value("Time", point.id), y: .value("Value", point.value))
                        .foregroundStyle(tint)
                        .lineStyle(StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                }
                if let current {
                    RuleMark(y: .value("Baseline", current.baseline))
                        .foregroundStyle(.secondary.opacity(0.5))
                        .lineStyle(StrokeStyle(lineWidth: 0.75, dash: [2, 3]))
                }
            }
            .chartXScale(domain: 0...max(points.count - 1, 1))
            .chartYScale(domain: (low - pad)...(high + pad))
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
            .chartLegend(.hidden)
            .frame(height: compact ? 54 : 86)
            .chartOverlay { proxy in
                PerformanceScrubOverlay(proxy: proxy, tint: tint, scrub: scrub, enabled: !compact, dotSize: 7, resting: points.last, x: \.id) { index in
                    points[min(max(index, 0), points.count - 1)]
                }
            }
            .accessibilityLabel("\(current == nil ? "Recorded brokerage balances, includes funding" : "Portfolio value chart"), \(shown.caption)")
        } else {
            if !points.isEmpty {
                Text(compact ? "Recording balances" : "Recording account values. A graph will appear after another successful sync.")
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: compact ? 54 : 86)
            } else if let error = performance.errors[shown] {
                Text(compact ? "Performance unavailable" : error)
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: compact ? 54 : 86)
            } else {
                RoundedRectangle(cornerRadius: 8).fill(.secondary.opacity(0.08)).frame(height: compact ? 54 : 86)
                    .redacted(reason: .placeholder)
            }
        }
    }

    private var rangePicker: some View {
        Picker("Range", selection: $performance.range) {
            ForEach(PortfolioPerformance.ranges) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .sensoryFeedback(.selection, trigger: performance.range)
    }
}

/// The value and change above the Home portfolio chart. It alone follows the held point, so scrubbing redraws only these lines.
private struct PortfolioCardSummary: View {
    let store: PortfolioStore
    let performance: PortfolioPerformance
    let shown: ChartRange
    let scrub: PerformanceScrub

    var body: some View {
        let today = performance.series[.day]
        let current = performance.series[shown]
        let selected = scrub.point
        let value = selected?.value ?? today?.last ?? store.snapshot.totalValue
        return VStack(alignment: .leading, spacing: 3) {
            if store.snapshot.itemIDs.contains(where: { store.snapshot.isStale($0) }) {
                Text("Not fully synced · showing cached values").font(.caption).foregroundStyle(.orange)
            }
            HStack(alignment: .firstTextBaseline) {
                Text(Money.text(value))
                    .font(.system(.title, design: .rounded).weight(.bold).monospacedDigit())
                    .numericTextTransition(value: value, animated: selected == nil)
                Spacer()
                if let selected {
                    Text(selected.date.formatted(shown.intraday ? .dateTime.month(.abbreviated).day().hour().minute() : .dateTime.month(.abbreviated).day().year()))
                        .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                }
            }
            if let selected, let current {
                changeLine(current.change(at: selected), percent: current.percent(at: selected), label: shown == .day ? "Today" : shown.caption, animated: false)
            } else {
                if let today { changeLine(today.change, percent: today.percent, label: today.estimatedFromHoldings ? "Today · est." : "Today") }
                if shown != .day, let current {
                    changeLine(current.change, percent: current.percent, label: current.estimatedFromHoldings ? shown.caption + " · est. from current holdings" : shown.caption)
                }
                if today == nil {
                    Text(performance.recorded[shown]?.isEmpty == false ? "Recorded balances · Includes funding" : performance.errors[shown] ?? "Loading performance…")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func changeLine(_ change: Double, percent: Double?, label: String, animated: Bool = true) -> some View {
        HStack(spacing: 6) {
            Text(Money.signed(change) + (percent.map { " (" + Money.percent($0) + ")" } ?? ""))
                .foregroundStyle(Money.tint(change))
                .numericTextTransition(value: change, animated: animated)
            Text(label).foregroundStyle(.secondary)
        }
        .font(.subheadline.weight(.semibold).monospacedDigit())
    }
}

struct HomeSectionHeader: View {
    let title: String
    let action: String?
    let perform: () -> Void

    init(_ title: String, action: String? = nil, perform: @escaping () -> Void = {}) {
        self.title = title
        self.action = action
        self.perform = perform
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.title3.weight(.bold))
            Spacer()
            if let action {
                Button(action, action: perform)
                    .font(.subheadline)
                    .foregroundStyle(Color.wireAccent)
                    .buttonStyle(.borderless)
            }
        }
        .padding(.horizontal, 4)
        .accessibilityAddTraits(.isHeader)
    }
}

extension View {
    @ViewBuilder
    func homeCard(id: String? = nil, in namespace: Namespace.ID? = nil) -> some View {
        if let id, let namespace {
            glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
                .glassEffectID(id, in: namespace)
        } else {
            glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
        }
    }
}

extension AnyTransition {
    /// The outgoing contents leave at once so two layouts never overlap; the new contents fade in.
    static var cardSwap: AnyTransition {
        .asymmetric(insertion: .opacity.animation(.easeOut(duration: 0.22)), removal: .identity)
    }
}
