import Charts
import SwiftUI

nonisolated struct PortfolioAccount: Identifiable {
    struct ID: Hashable { let item: String; let name: String }
    let id: ID
    let institution: String
    let name: String
    let positions: [Position]
    var reportedValue: Double?
    var history: InvestmentHistory?

    static func group(_ snapshot: PortfolioSnapshot) -> [Self] {
        guard let balances = snapshot.accountBalances, !balances.isEmpty else { return group(snapshot.positions) }
        var accounts = balances.map { balance in
            Self(id: ID(item: balance.itemID, name: balance.accountID), institution: balance.institution, name: balance.name,
                 positions: snapshot.positions.filter { $0.itemID == balance.itemID && $0.id.hasPrefix(balance.accountID + "|") }, reportedValue: balance.value, history: snapshot.histories?.first { $0.itemID == balance.itemID })
        }
        let represented = Set(accounts.flatMap { $0.positions.map(\.id) })
        accounts += group(snapshot.positions.filter { !represented.contains($0.id) })
        return accounts.sorted { ($0.institution, $0.name) < ($1.institution, $1.name) }
    }

    static func group(_ positions: [Position]) -> [Self] {
        Dictionary(grouping: positions) { position in
            ID(item: position.itemID, name: position.id.contains("|") ? String(position.id.split(separator: "|")[0]) : position.account)
        }
            .map { Self(id: $0.key, institution: $0.value[0].institution, name: $0.value[0].account, positions: $0.value) }
            .sorted { ($0.institution, $0.name) < ($1.institution, $1.name) }
    }
}

nonisolated struct PortfolioHolding: Identifiable {
    enum Sort: String, CaseIterable, Identifiable {
        case value = "Value", symbol = "Symbol", gain = "Gain"
        var id: Self { self }
    }
    let symbol: String
    let positions: [Position]
    var id: String { symbol }
    var name: String { positions.first(where: { $0.option == nil })?.name ?? symbol }
    var value: Double? {
        let values = positions.compactMap(\.value)
        return values.isEmpty ? nil : values.reduce(0, +)
    }
    var gain: Double? {
        let gains = positions.compactMap(\.gain)
        return gains.isEmpty ? nil : gains.reduce(0, +)
    }
    var partialValue: Bool { positions.contains { $0.value == nil } }
    var partialGain: Bool { positions.contains { $0.gain == nil } }
    var estimated: Bool { positions.contains { $0.isEstimated } }
    var shares: Double { positions.filter { $0.option == nil }.reduce(0) { $0 + $1.quantity } }
    var options: Int { positions.filter { $0.option != nil }.count }
    var accountCount: Int { PortfolioAccount.group(positions).count }

    static func group(_ positions: [Position], search: String, sort: Sort) -> [Self] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return Dictionary(grouping: positions, by: \.symbol)
            .map { Self(symbol: $0.key, positions: $0.value.sorted { $0.id < $1.id }) }
            .filter { query.isEmpty || $0.symbol.localizedCaseInsensitiveContains(query) || $0.positions.contains { ($0.name ?? "").localizedCaseInsensitiveContains(query) } }
            .sorted {
                switch sort {
                case .symbol: return $0.symbol < $1.symbol
                case .value:
                    if $0.value != $1.value { return ($0.value ?? -.infinity) > ($1.value ?? -.infinity) }
                case .gain:
                    if $0.gain != $1.gain { return ($0.gain ?? -.infinity) > ($1.gain ?? -.infinity) }
                }
                return $0.symbol < $1.symbol
            }
    }
}

struct PortfolioHoldingRow: View {
    let holding: PortfolioHolding
    let store: PortfolioStore
    @State private var expanded = false

    init(holding: PortfolioHolding, store: PortfolioStore = .shared) {
        self.holding = holding
        self.store = store
        #if DEBUG
        _expanded = State(initialValue: CommandLine.arguments.contains("-portfolioExpanded") && ["AAPL", "NVDA"].contains(holding.symbol))
        #endif
    }

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            ForEach(PortfolioAccount.group(holding.positions)) { account in
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(account.institution) · \(account.name)")
                        .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(account.positions) { position in
                        NavigationLink {
                            PortfolioPositionDetail(position: position, store: store)
                        } label: {
                            PositionRow(position: position, showsAccount: false)
                        }
                    }
                }
                .padding(.vertical, 6)
            }
            NavigationLink(value: MarketSymbol(id: holding.symbol)) {
                Label("\(holding.symbol) chart & position details", systemImage: "chart.xyaxis.line")
                    .font(.subheadline)
            }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                Text(holding.symbol).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(holding.name).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        Text(composition).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    VStack(alignment: .trailing, spacing: 4) {
                        Text(holding.value.map { (holding.partialValue ? "Known " : "") + Money.text($0) } ?? "Unavailable")
                            .font(.body.weight(.semibold)).monospacedDigit()
                            .numericTextTransition(value: holding.value)
                        if let gain = holding.gain {
                            Text((holding.estimated ? "≈" : "") + Money.signed(gain))
                                .font(.caption.weight(.medium)).monospacedDigit().foregroundStyle(Money.tint(gain))
                            Text(holding.partialGain ? "Partial unrealized" : "Unrealized")
                                .font(.caption2).foregroundStyle(.secondary)
                        } else {
                            Text("Unrealized unavailable").font(.caption2).foregroundStyle(.secondary)
                            Text(holding.positions.contains { $0.costBasis == nil } ? "Cost unavailable" : "Value unavailable")
                                .font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .padding(.vertical, 3)
            .accessibilityElement(children: .combine)
        }
        .tint(.wireAccent)
    }

    private var composition: String {
        var parts: [String] = []
        if holding.positions.contains(where: { $0.option == nil }) {
            parts.append("\(holding.shares.formatted(.number.precision(.fractionLength(0...4)))) shares")
        }
        if holding.options > 0 { parts.append("\(holding.options) option\(holding.options == 1 ? "" : "s")") }
        parts.append("\(holding.accountCount) account\(holding.accountCount == 1 ? "" : "s")")
        return parts.joined(separator: " · ")
    }
}

struct LiveDayChange: Equatable {
    let change: Double
    /// The brokerage balance plus the holdings' live moves since it was reported.
    let value: Double
    var estimated = false
    /// Some holdings have no move today and are left out of `change`.
    var partial = false

    var percent: Double? { value - change > 0 ? change / (value - change) : nil }

    /// Today's move summed from the same rows every screen lists, so the Portfolio header, its sections, the Today card
    /// and the ticker can't disagree.
    static func total(_ rows: [PositionMoversCard.Row]) -> (change: Double, estimated: Bool, partial: Bool)? {
        guard rows.contains(where: { $0.dollars != nil || $0.estimatedMove != nil }) else { return nil }
        return (rows.compactMap { $0.dollars ?? $0.estimatedMove }.reduce(0, +),
                rows.contains { ($0.dayEstimated && $0.dollars != nil) || ($0.proxy != nil && $0.dollars != nil) || ($0.dollars == nil && $0.estimatedMove != nil) },
                rows.contains { $0.dollars == nil && $0.estimatedMove == nil })
    }

    static func current(_ snapshot: PortfolioSnapshot, quotes: [String: MarketQuote], options: [String: OptionQuote], now: Date = .now) -> LiveDayChange? {
        let rows = PositionMoversCard.rows(positions: snapshot.positions, quotes: quotes, options: options, now: now, snapshot: snapshot)
        guard let total = total(rows) else { return nil }
        return LiveDayChange(change: total.change, value: snapshot.totalValue + adjustment(rows, positions: snapshot.positions),
                             estimated: total.estimated, partial: total.partial)
    }

    /// How far live prices have moved the holdings from the values the brokerage last reported. Brokerages report options
    /// (and often stocks) at the previous close, so their balance doesn't yet include these moves.
    static func adjustment(_ rows: [PositionMoversCard.Row], positions: [Position]) -> Double {
        var byKey: [String: [Position]] = [:]
        byKey.reserveCapacity(positions.count)
        for position in positions {
            let key = position.option == nil ? HomeSymbols.normalize(position.symbol) : position.id
            byKey[key, default: []].append(position)
        }
        return rows.reduce(0) { sum, row in
            guard let live = row.value, let synced = byKey[row.id], !synced.isEmpty, synced.allSatisfy({ $0.value != nil }) else { return sum }
            let delta = live - synced.compactMap(\.value).reduce(0, +)
            return delta.isFinite ? sum + delta : sum
        }
    }
}

/// One set of option quotes for every screen that values held contracts, so they price them identically and fetch once.
@Observable final class HeldOptionQuotes {
    static let shared = HeldOptionQuotes()

    nonisolated private struct SavedQuotes: Codable, Sendable {
        let quotes: [String: OptionQuote]
        let fetchedAt: Date
        let fetchedIDs: [String]
    }

    private(set) var quotes: [String: OptionQuote] = [:]
    private(set) var fetchedAt: Date?
    private var fetchedIDs: Set<String> = []
    private var inFlight: Task<Void, Never>?
    @ObservationIgnored private let fetchQuote: @Sendable (String, OptionDetail) async throws -> OptionQuote?
    @ObservationIgnored private let clock: () -> Date
    @ObservationIgnored private let persistsToDisk: Bool
    @ObservationIgnored private let cacheNamespace: String

    init(
        fetchQuote: @escaping @Sendable (String, OptionDetail) async throws -> OptionQuote? = { try await OptionChain.quote(symbol: $0, option: $1) },
        clock: @escaping () -> Date = { .now },
        persistsToDisk: Bool = true,
        cacheNamespace: String = "held-options"
    ) {
        self.fetchQuote = fetchQuote
        self.clock = clock
        self.persistsToDisk = persistsToDisk
        self.cacheNamespace = cacheNamespace
        if persistsToDisk, let saved = DiskCache.load(namespace: cacheNamespace, key: "quotes", as: SavedQuotes.self)?.value {
            quotes = saved.quotes
            fetchedAt = saved.fetchedAt
            fetchedIDs = Set(saved.fetchedIDs)
        }
    }

    func refresh(_ positions: [Position], maxAge: TimeInterval = 25) async {
        let held = positions.compactMap { position in position.option.flatMap { $0.daysLeft >= 0 ? (position, $0) : nil } }
        let ids = Set(held.map { $0.0.id })
        guard !held.isEmpty else {
            quotes = [:]
            fetchedAt = nil
            fetchedIDs = []
            if persistsToDisk { DiskCache.remove(namespace: cacheNamespace, key: "quotes") }
            return
        }
        if let inFlight { await inFlight.value }
        let now = clock()
        let sessionStart = MarketClock.tradingDayStart(for: now)
        if let fetchedAt, ids.isSubset(of: fetchedIDs), fetchedAt >= sessionStart {
            let age = now.timeIntervalSince(fetchedAt)
            if age >= 0 && age < maxAge { return }
        }
        let fetch = fetchQuote
        let task = Task {
            let outcome = await withTaskGroup(of: (String, OptionQuote?, Bool).self) { group in
                for (position, option) in held {
                    let symbol = HomeSymbols.normalize(position.symbol)
                    group.addTask {
                        do { return (position.id, try await fetch(symbol, option), true) }
                        catch { return (position.id, nil, false) }
                    }
                }
                var result: [String: OptionQuote] = [:]
                var anySucceeded = false
                for await (id, quote, succeeded) in group {
                    if succeeded { anySucceeded = true }
                    if let quote { result[id] = quote }
                }
                return (result, anySucceeded)
            }
            // A failed fetch drops the contract back to its synced value rather than keeping an older quote as current.
            quotes = outcome.0
            if outcome.1 {
                let stamp = clock()
                fetchedAt = stamp
                fetchedIDs = ids
                if persistsToDisk {
                    let saved = SavedQuotes(quotes: outcome.0, fetchedAt: stamp, fetchedIDs: ids.sorted())
                    DiskCache.save(namespace: cacheNamespace, key: "quotes", value: saved, at: stamp)
                }
            }
        }
        inFlight = task
        await task.value
        inFlight = nil
    }
}

struct PortfolioOverview: View {
    let snapshot: PortfolioSnapshot
    var title = "All accounts"
    var accounts: [PortfolioAccount] = []
    /// Today's move summed from the holdings rows, so options count even when the intraday series can't price them.
    var liveToday: LiveDayChange?
    var showsFundingLink = true
    /// The margin loan, added back so the page shows what the holdings and cash are worth rather than the equity left after the loan.
    var marginAddBack: Double = 0
    @State private var funding = PortfolioFundingStore.shared
    @State private var performance: PortfolioPerformance
    @State private var scrub = PerformanceScrub()
    @State private var refreshing = false
    @State private var explainingHistory = false
    @Environment(\.scenePhase) private var phase

    init(snapshot: PortfolioSnapshot, title: String = "All accounts", accounts: [PortfolioAccount] = [], liveToday: LiveDayChange? = nil, allAccounts: Bool = false, showsFundingLink: Bool = true, marginAddBack: Double = 0) {
        self.snapshot = snapshot
        self.showsFundingLink = showsFundingLink
        self.marginAddBack = marginAddBack
        self.title = title
        self.accounts = accounts
        self.liveToday = liveToday
        // All accounts reuses the series the app has been keeping warm, so opening the tab shows the real graph at once.
        _performance = State(initialValue: allAccounts ? .shared : PortfolioPerformance(publishesWidgets: false))
    }

    private var range: ChartRange { performance.range }
    private var live: LiveDayChange? { range == .day ? liveToday : nil }
    // The 1D line keeps its intraday shape but is tilted to start at yesterday's close and end at the live value, so the line,
    // its baseline and the number above it all describe the same move. Until the intraday prices load there is no line.
    private var series: PerformanceSeries? {
        guard let live else { return performance.series[range].map(grossed) }
        guard let day = performance.series[.day], let first = day.points.first, let lastPoint = day.points.last, day.points.count > 1 else { return nil }
        let start = live.value - live.change
        let span = max(lastPoint.date.timeIntervalSince(first.date), 1)
        let head = start - first.value, tail = live.value - lastPoint.value
        return PerformanceSeries(points: day.points.map { point in
            let progress = point.date.timeIntervalSince(first.date) / span
            return PerformancePoint(id: point.id, date: point.date, value: point.value + head + (tail - head) * progress)
        }, baseline: start, estimatedFromHoldings: day.estimatedFromHoldings)
    }
    private var recorded: [PerformancePoint] { (performance.recorded[range] ?? []).map(grossed) }
    // Brokerage balances are equity, so a loan that is constant over the range shifts every point by the same amount.
    // Dollar gains, and transaction-based rates, describe the same money either way and are kept as they are.
    private func grossed(_ point: PerformancePoint) -> PerformancePoint {
        guard marginAddBack != 0 else { return point }
        return PerformancePoint(id: point.id, date: point.date, value: point.value + marginAddBack, gain: point.gain, rate: point.rate)
    }
    private func grossed(_ series: PerformanceSeries) -> PerformanceSeries {
        guard marginAddBack != 0 else { return series }
        return PerformanceSeries(points: series.points.map(grossed), baseline: series.baseline + marginAddBack,
                                 transactionBased: series.transactionBased, estimatedFromHoldings: series.estimatedFromHoldings)
    }
    private var confirmedFunding: AccountFunding? { funding.combined(for: accounts) }

    var body: some View {
        // Built once per render: the 1D line is re-tilted from every intraday point, and several sections read it.
        let series = self.series
        let recorded = self.recorded
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                PortfolioOverviewHeadline(scrub: scrub, series: series, live: live, range: range,
                                          reportedValue: snapshot.reportedValue.map { $0 + marginAddBack }, totalValue: snapshot.totalValue + marginAddBack)
                Spacer(minLength: 0)
                Button { explainingHistory = true } label: {
                    Image(systemName: "info.circle").font(.body).foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(series == nil && !recorded.isEmpty ? "About recorded balances" : series?.estimatedFromHoldings == true ? "About this estimate" : "About transaction-based performance")
            }
            if let totals = confirmedFunding, let value = snapshot.reportedValue, let gain = totals.gain(value: value) {
                VStack(alignment: .leading, spacing: 5) {
                    Text("Account gain · all time").font(.caption).foregroundStyle(.secondary)
                    Text((totals.approximate == true ? "≈" : "") + Money.signed(gain))
                        .font(.title3.weight(.semibold)).monospacedDigit().foregroundStyle(Money.tint(gain))
                        .numericTextTransition(value: gain)
                    HStack(alignment: .top, spacing: 16) {
                        metric("Money in", Money.text(totals.contributed))
                        metric("Money out", Money.text(totals.withdrawn ?? 0))
                    }

                }
            } else if accounts.count == 1, let account = accounts.first, let history = account.history {
                // Lifetime gain needs confirmed funding, so without it only the recorded flows are shown rather than a prompt.
                let flows = InvestmentCashFlows(history: history, accountID: account.id.name, institution: account.institution)
                HStack(alignment: .top, spacing: 16) {
                    metric("Recorded deposits", Money.text(flows.contributed))
                    metric("Recorded withdrawals", Money.text(flows.withdrawn))
                }
            }
            chart(series: series, recorded: recorded)
            if let series {
                Text(series.estimatedFromHoldings ? "Estimated from current holdings" : "Recorded balances")
                    .font(.caption.weight(.medium)).foregroundStyle(.secondary)
            }
            GlassSegmentedPicker(options: PortfolioPerformance.ranges, selection: $performance.range, title: \.rawValue, accessibilityTitle: \.caption)
            if showsFundingLink {
                NavigationLink {
                    if accounts.count == 1, let account = accounts.first, let history = account.history {
                        PortfolioHistoryView(account: account, history: history)
                    } else { PortfolioFundingView(accounts: accounts) }
                } label: {
                    Label("Funding & trades", systemImage: "arrow.down.arrow.up")
                        .font(.subheadline)
                }
            }
        }
        .alert("About this chart", isPresented: $explainingHistory) {
            Button("OK", role: .cancel) {}
        } message: {
            if series == nil, !recorded.isEmpty {
                Text("These are brokerage-reported account values saved during successful syncs, including cash and options. Plaid's underlying values may be delayed. Only recorded observations are shown; missing earlier dates are not reconstructed. Deposits and withdrawals affect these values, so this is not an investment-return chart.\n\n" + (performance.errors[range] ?? "Complete trade-based performance is unavailable."))
            } else if series?.estimatedFromHoldings == true {
                Text("Exact trade-based history is unavailable, so this values your current non-option holdings at past prices plus current cash and options. It ignores past trades, deposits and withdrawals.")
            } else {
                Text("Daily values reconstruct holdings and cash from recorded trades, including positions sold in full. Dollar gain excludes external deposits and withdrawals and includes income and fees. Percentage uses Modified Dietz, weighting funding by time invested. Order dates are used when available, otherwise posting dates; flows are treated as end-of-day. Values end at the latest brokerage sync. Missing history, option prices or unresolved corporate actions make performance unavailable.")
            }
        }
        .task(id: range) { await refresh() }
        .task(id: snapshot.updated) { await refresh() }
        .task(id: snapshot.failedItemIDs) { await refresh() }
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        .onChange(of: range) { scrub.point = nil }
        .onChange(of: snapshot.positions) { scrub.point = nil }
        .onChange(of: snapshot.updated) { scrub.point = nil }
    }

    private func refresh() async {
        #if DEBUG
        if CommandLine.arguments.contains("-portfolioRecordedPreview") || CommandLine.arguments.contains("-portfolioPartialSync") {
            await performance.refresh(snapshot)
            return
        }
        if CommandLine.arguments.contains("-portfolioLedgerPreview") {
            do {
                let built = try PortfolioLedger(snapshot: snapshot, start: LedgerPreview.day(-4)).build(prices: LedgerPreview.prices)
                performance.preview(range, series: built)
            } catch { performance.previewFailure(range, message: error.localizedDescription) }
            return
        }
        if CommandLine.arguments.contains("-portfolioPreview") {
            for range in PortfolioPerformance.ranges {
                let step: TimeInterval = range == .day ? 300 : 86400
                let baseValue: Double = snapshot.totalValue - 650
                let points: [PerformancePoint] = (0..<60).map { index in
                    let offset = Double(index)
                    let date = Date.now.addingTimeInterval(Double(index - 59) * step)
                    let wave = sin(offset * 0.4) * 160
                    let value = baseValue + offset * 11 + wave
                    return PerformancePoint(id: index, date: date, value: value)
                }
                performance.preview(range, series: PerformanceSeries(points: points, baseline: baseValue))
            }
            return
        }
        #endif
        guard !refreshing else { return }
        refreshing = true
        repeat {
            let requested = performance.range
            await performance.refresh(snapshot)
            if requested == performance.range || Task.isCancelled { break }
        } while true
        refreshing = false
    }

    private func metric(_ title: String, _ value: String, tint: Color? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(value).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(tint ?? .primary)
                .numericTextTransition(text: value)
                .lineLimit(1).minimumScaleFactor(0.65)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func chart(series: PerformanceSeries?, recorded: [PerformancePoint]) -> some View {
        // On 1D with live quotes, never substitute stale prior-day recorded balance dots for the intraday curve.
        let fallback = (range == .day && live != nil) ? [] : recorded
        let points = series?.points ?? fallback
        if points.count > 1 {
            let values = points.map(\.value) + (series.map { [$0.baseline] } ?? [])
            let low = values.min() ?? 0
            let high = values.max() ?? 1
            let pad = max((high - low) * 0.1, 1)
            let tint = series.map { Money.tint($0.change) } ?? Color.wireAccent
            Chart {
                ForEach(points) { point in
                    AreaMark(x: .value("Date", point.date), yStart: .value("Floor", low - pad), yEnd: .value("Value", point.value))
                        .foregroundStyle(LinearGradient(colors: [tint.opacity(0.22), tint.opacity(0)], startPoint: .top, endPoint: .bottom))
                    LineMark(x: .value("Date", point.date), y: .value("Value", point.value))
                        .foregroundStyle(tint).lineStyle(StrokeStyle(lineWidth: 2))
                    if series == nil {
                        PointMark(x: .value("Date", point.date), y: .value("Value", point.value))
                            .foregroundStyle(tint).symbolSize(12)
                    }
                }
                if let series {
                    RuleMark(y: .value("Baseline", series.baseline))
                        .foregroundStyle(.secondary.opacity(0.4)).lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 4]))
                }
            }
            .chartYScale(domain: (low - pad)...(high + pad))
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 4)) { value in
                    AxisGridLine().foregroundStyle(.quaternary)
                    AxisValueLabel { if let amount = value.as(Double.self) { Text(amount, format: .currency(code: "USD").precision(.fractionLength(0))).monospacedDigit() } }
                }
            }
            .chartXAxis { AxisMarks(values: .automatic(desiredCount: 4)) { AxisValueLabel() } }
            .frame(height: 190)
            .chartOverlay { proxy in
                PerformanceScrubOverlay(proxy: proxy, tint: tint, scrub: scrub, x: \.date) { date in
                    points.nearest(to: date)
                }
            }
            .accessibilityLabel("\(series == nil ? "Recorded brokerage balances" : "Estimated portfolio value"), \(range.caption)")
        } else {
            VStack(spacing: 8) {
                if series == nil, !fallback.isEmpty {
                    Image(systemName: "chart.xyaxis.line")
                    Text("Recording account values. A graph will appear after another successful sync.")
                } else if let error = performance.errors[range], !refreshing {
                    Image(systemName: "chart.xyaxis.line"); Text(error)
                } else { ProgressView() }
            }
            .font(.subheadline).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 190)
        }
    }
}

/// The value and change above the overview chart. It alone follows the held point, so scrubbing redraws only these lines.
private struct PortfolioOverviewHeadline: View {
    let scrub: PerformanceScrub
    let series: PerformanceSeries?
    let live: LiveDayChange?
    let range: ChartRange
    let reportedValue: Double?
    let totalValue: Double

    var body: some View {
        let selected = scrub.point
        // Shown only when it says something the number alone doesn't: which kind of value is being scrubbed, or that
        // the total is built from holdings because the brokerage reported no balance.
        let eyebrow: String? = selected != nil ? (series == nil ? "Recorded value" : "Estimated value") : (reportedValue == nil ? "Holdings + cash" : nil)
        let headline: (change: Double, percent: Double?)? = {
            if let selected, let series { return (series.change(at: selected), series.percent(at: selected)) }
            if selected == nil, let live { return (live.change, live.percent) }
            return series.map { ($0.change, $0.percent) }
        }()
        VStack(alignment: .leading, spacing: 5) {
            if let eyebrow {
                Text(eyebrow).font(.subheadline).foregroundStyle(.secondary)
            }
            // A live estimate (stocks and options repriced from current quotes) replaces the last synced balance while it is available.
            let shown = selected?.value ?? live?.value ?? (range == .day && series?.estimatedFromHoldings == true ? series?.last : nil) ?? totalValue
            Text(Money.text(shown))
                .font(.system(.largeTitle, design: .rounded).weight(.bold)).monospacedDigit()
                .minimumScaleFactor(0.6).lineLimit(1)
                .numericTextTransition(value: shown, animated: selected == nil)
            if let (change, percent) = headline {
                HStack(spacing: 4) {
                    Text((selected == nil && live?.estimated == true ? "≈" : "") + Money.signed(change) + (percent.map { " (\(Money.percent($0)))" } ?? ""))
                        .numericTextTransition(value: change, animated: selected == nil)
                    Text(selected.map { range == .day ? $0.date.formatted(date: .omitted, time: .shortened) : $0.date.formatted(.dateTime.month(.abbreviated).day().year()) } ?? (live?.partial == true ? range.caption + " · partial" : range.caption))
                        .foregroundStyle(.secondary)
                }
                .font(.subheadline.weight(.medium)).monospacedDigit()
                .foregroundStyle(Money.tint(change))
            } else if let selected {
                Text(selected.date.formatted(.dateTime.month(.abbreviated).day().year()))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

extension Array where Element == PerformancePoint {
    func nearest(to date: Date) -> PerformancePoint? {
        self.min { abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date)) }
    }
}

struct PortfolioGainSummary: View {
    let positions: [Position]

    var body: some View {
        let known = positions.filter { $0.gain != nil }
        let gain = known.reduce(0) { $0 + ($1.gain ?? 0) }
        VStack(alignment: .leading, spacing: 5) {
            LabeledContent(known.count == positions.count ? "Unrealized gain" : "Partial unrealized gain") {
                Text(known.isEmpty ? "Unavailable" : (known.contains { $0.isEstimated } ? "≈" : "") + Money.signed(gain))
                    .monospacedDigit().foregroundStyle(known.isEmpty ? .secondary : Money.tint(gain))
            }
            Text("Cost available for \(known.count) of \(positions.count) positions · \(known.filter { $0.isEstimated }.count) estimated")
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}
