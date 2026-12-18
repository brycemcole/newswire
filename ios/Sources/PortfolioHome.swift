import Charts
import SwiftUI

/// The Portfolio tab: value and graph on top, accounts, then stocks and options with live prices.
/// With nothing linked it shows clearly labelled sample data so the layout is visible; sample numbers never reach the shared store.
struct PortfolioHome: View {
    @State private var store = PortfolioStore.shared
    @State private var board = MarketBoard.shared
    @State private var held = HeldOptionQuotes.shared
    @State private var account: PortfolioAccount.ID?
    @State private var sampleAccount: Int?
    @State private var sampleRange = SamplePortfolio.Range.month
    @State private var selectedDate: Date?
    @State private var showingSettings = false
    @State private var navigator = AppNavigator.shared
    @Environment(\.scenePhase) private var scenePhase

    private var accounts: [PortfolioAccount] { PortfolioAccount.group(store.snapshot) }
    private var isSample: Bool { accounts.isEmpty && store.snapshot.cash == 0 }

    // MARK: Real data

    private func selectedPositions(in accounts: [PortfolioAccount]) -> [Position] {
        guard let account else { return store.snapshot.positions }
        return accounts.first { $0.id == account }?.positions ?? []
    }

    private func overviewSnapshot(in accounts: [PortfolioAccount]) -> PortfolioSnapshot {
        guard let account, let entry = accounts.first(where: { $0.id == account }) else { return store.snapshot }
        let balances = store.snapshot.accountBalances?.filter { $0.itemID == account.item && $0.accountID == account.name }
        let residual = entry.reportedValue.map { $0 - entry.positions.compactMap(\.value).reduce(0, +) }
        var scoped = store.snapshot.itemScope(account.item)
        scoped.positions = entry.positions
        scoped.cashByItem = residual.map { [account.item: $0] } ?? [:]
        scoped.accountBalances = balances
        return scoped
    }

    private func lines(from rows: [PositionMoversCard.Row], positions: [Position]) -> [HoldingLine] {
        let optionIDs = Set(positions.filter { $0.option != nil }.map(\.id))
        return rows.map { row in
            let isOption = optionIDs.contains(row.id)
            let valueText = row.value.map(HomeFormat.whole)
            let detail = row.detail.components(separatedBy: " · ").filter { $0 != valueText && $0 != valueText.map({ "≈" + $0 }) }.joined(separator: " · ")
            return HoldingLine(id: row.id, symbol: row.symbol, title: row.title, detail: detail, value: row.value,
                               dayDollars: row.dollars, dayPercent: row.percent, fallback: row.fallback?.text, fallbackTint: row.fallback?.tint,
                               isOption: isOption, urgent: row.urgent, estimated: row.proxy != nil, valueEstimated: row.valueEstimated,
                               estimatedMove: row.estimatedMove)
        }
    }

    private func liveToday(snapshot: PortfolioSnapshot, rows: [PositionMoversCard.Row]) -> LiveDayChange? {
        guard let total = LiveDayChange.total(rows) else { return nil }
        return LiveDayChange(change: total.change, value: snapshot.totalValue + LiveDayChange.adjustment(rows, positions: snapshot.positions),
                             estimated: total.estimated, partial: total.partial)
    }

    private func liveAdjustment(_ positions: [Position]) -> Double {
        LiveDayChange.adjustment(PositionMoversCard.rows(positions: positions, quotes: board.quotes, options: held.quotes, now: .now), positions: positions)
    }

    // MARK: Body

    var body: some View {
        let currentAccounts = accounts
        let sample = currentAccounts.isEmpty && store.snapshot.cash == 0
        let positions = selectedPositions(in: currentAccounts)
        let scopeSnapshot = overviewSnapshot(in: currentAccounts)
        let computedRows: [PositionMoversCard.Row] = sample ? [] : {
            _ = store.snapshot.updated
            return PositionMoversCard.rows(positions: positions, quotes: board.quotes, options: held.quotes, now: .now)
        }()
        let allRows: [PositionMoversCard.Row] = sample ? [] : (account == nil
            ? computedRows
            : PositionMoversCard.rows(positions: store.snapshot.positions, quotes: board.quotes, options: held.quotes, now: .now))
        let allLiveAdjustment: Double = sample ? 0 : LiveDayChange.adjustment(allRows, positions: store.snapshot.positions)
        let today = sample ? nil : liveToday(snapshot: scopeSnapshot, rows: computedRows)
        let lines = sample ? SamplePortfolio.lines(account: sampleAccount) : self.lines(from: computedRows, positions: positions)
        let stockLines = lines.filter { !$0.isOption }
        let optionLines = lines.filter(\.isOption)

        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if sample { sampleBanner.padding(.bottom, 22) }
                    header(sample: sample, accounts: currentAccounts, snapshot: scopeSnapshot, liveToday: today)
                        .padding(.bottom, 22)
                    accountStrip(sample: sample, accounts: currentAccounts, allAdjustment: allLiveAdjustment, allRows: allRows)
                        .padding(.bottom, 22)
                    cashRow(sample: sample, scope: account == nil ? store.snapshot : scopeSnapshot)
                        .padding(.bottom, 22)
                    section("Stocks & ETFs", stockLines)
                    section("Options", optionLines)
                    if lines.isEmpty && !sample {
                        ContentUnavailableView("No open positions", systemImage: "chart.pie",
                                               description: Text("Cash and sale proceeds remain included in your account value."))
                            .padding(.bottom, 22)
                    }
                    NavigationLink {
                        ProactiveAgentView()
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "shield.lefthalf.filled")
                                .font(.title3)
                                .foregroundStyle(ProactiveAgentStore.shared.atRiskThesisCount > 0 ? Color.orange : Color.accentColor)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Proactive Agent")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Text(ProactiveAgentStore.shared.compactSummary)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(14)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 22)
                    Button { showingSettings = true } label: {
                        Label("Brokerages, funding and sync", systemImage: "gearshape").font(.subheadline)
                    }
                    .padding(.top, 4)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .refreshable { if !sample { await store.sync() } }
            .navigationTitle("Portfolio")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: MarketSymbol.self) { QuoteDetail(symbol: $0.id) }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { showingSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Brokerages and sync")
                }
            }
            .sheet(isPresented: $showingSettings) { PortfolioView() }
            .asksAbout(AskContext(screen: askScreen(sample: sample, positions: positions)))
            .task {
                if store.items.isEmpty && store.snapshot.positions.isEmpty {
                    store.reloadFromKeychain()
                }
                let snapshot = store.snapshot
                let needsSync = !currentAccounts.isEmpty && (snapshot.updated ?? .distantPast).timeIntervalSinceNow < -300
                async let syncTask: Void = { if needsSync { await store.sync() } }()
                async let proactiveTask: Void = ProactiveAgentStore.shared.ensureLoaded()
                _ = await (syncTask, proactiveTask)
            }
            .task(id: "\(store.snapshot.updated?.timeIntervalSince1970 ?? 0)-\(scenePhase == .active)-\(navigator.tab == .portfolio)-\(sample)") { await refreshQuotes() }
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
    }

    private func askScreen(sample: Bool, positions: [Position]) -> String {
        if sample { return "The Portfolio tab showing sample data because no brokerage is linked on this install." }
        let valued = positions.filter { $0.value != nil }.sorted { ($0.value ?? 0) > ($1.value ?? 0) }
        let total = valued.compactMap(\.value).reduce(0, +)
        let top = valued.prefix(12).map { "\($0.symbol) \(Money.text($0.value ?? 0))" }.joined(separator: ", ")
        return "The Portfolio screen: \(valued.count) positions worth \(Money.text(total)). Largest: \(top)."
    }

    // MARK: Header and chart

    @ViewBuilder private func header(sample: Bool, accounts: [PortfolioAccount], snapshot: PortfolioSnapshot, liveToday: LiveDayChange?) -> some View {
        if sample {
            sampleHeader
        } else {
            PortfolioOverview(snapshot: snapshot, title: account == nil ? "All accounts" : accounts.first { $0.id == account }?.institution ?? "Account",
                              accounts: account.flatMap { id in accounts.first { $0.id == id }.map { [$0] } } ?? accounts,
                              liveToday: liveToday, allAccounts: account == nil)
                .id(account)
        }
    }

    private var sampleHeader: some View {
        let series = SamplePortfolio.series(range: sampleRange, end: SamplePortfolio.total(account: sampleAccount), seed: Double(sampleAccount ?? 2))
        let selected = selectedDate.flatMap { date in series.min { abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date)) } }
        let shown = selected ?? series.last!
        let change = shown.value - series.first!.value
        let percent = change / series.first!.value * 100
        let tint = HomeFormat.tint(change)
        return VStack(alignment: .leading, spacing: 8) {
            Text(Money.text(shown.value))
                .font(.system(.largeTitle, design: .rounded).weight(.bold)).monospacedDigit()
                .numericTextTransition(value: shown.value)
            Text("\(HomeFormat.dollars(change)) (\(HomeFormat.percent(percent))) · \(sampleRange.caption)")
                .font(.subheadline.weight(.medium)).monospacedDigit().foregroundStyle(tint)
            Chart(series) { point in
                LineMark(x: .value("Date", point.date), y: .value("Value", point.value))
                    .interpolationMethod(.monotone).foregroundStyle(tint).lineStyle(StrokeStyle(lineWidth: 2))
                if let selected, selected.id == point.id {
                    RuleMark(x: .value("Date", point.date)).foregroundStyle(.secondary.opacity(0.5))
                    PointMark(x: .value("Date", point.date), y: .value("Value", point.value)).foregroundStyle(tint)
                }
            }
            .chartXSelection(value: $selectedDate)
            .chartXAxis(.hidden).chartYAxis(.hidden)
            .chartYScale(domain: (series.map(\.value).min() ?? 0) * 0.995 ... (series.map(\.value).max() ?? 1) * 1.005)
            .frame(height: 190)
            Picker("Range", selection: $sampleRange) {
                ForEach(SamplePortfolio.Range.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
        }
    }

    private var sampleBanner: some View {
        Button { showingSettings = true } label: {
            HStack(spacing: 10) {
                Image(systemName: "eye").foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Sample data").font(.subheadline.weight(.semibold))
                    Text("No brokerage is linked on this install. Link one to see your own portfolio.").font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(12)
            .background(.orange.opacity(0.12), in: .rect(cornerRadius: 16))
        }
        .buttonStyle(.plain)
    }

    // MARK: Accounts

    private func accountStrip(sample: Bool, accounts: [PortfolioAccount], allAdjustment: Double, allRows: [PositionMoversCard.Row]) -> some View {
        ScrollViewReader { proxy in
        ScrollView(.horizontal) {
            LazyHStack(spacing: 10) {
                if sample {
                    accountCard(title: "All accounts", subtitle: "\(SamplePortfolio.accountNames.count) accounts", value: SamplePortfolio.total(account: nil), selected: sampleAccount == nil) { sampleAccount = nil }
                        .id("all")
                    ForEach(SamplePortfolio.accountNames.indices, id: \.self) { index in
                        accountCard(title: SamplePortfolio.accountNames[index], subtitle: SamplePortfolio.institutions[index], value: SamplePortfolio.total(account: index), selected: sampleAccount == index) { sampleAccount = index }
                            .id("sample-\(index)")
                    }
                } else {
                    accountCard(title: "All accounts", subtitle: "\(accounts.count) account\(accounts.count == 1 ? "" : "s")", value: store.snapshot.totalValue + allAdjustment, selected: account == nil) { account = nil }
                        .id("all")
                    ForEach(accounts) { entry in
                        let value = entry.reportedValue ?? entry.positions.compactMap(\.value).reduce(0, +)
                        let adjustment = accounts.count == 1 ? allAdjustment : liveAdjustment(entry.positions)
                        accountCard(title: entry.name, subtitle: entry.institution, value: value + adjustment, selected: account == entry.id) { account = entry.id }
                            .id("\(entry.id.item)|\(entry.id.name)")
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
        .onChange(of: sampleAccount) { _, new in withAnimation { proxy.scrollTo(new.map { "sample-\($0)" } ?? "all", anchor: .center) } }
        .onChange(of: account) { _, new in withAnimation { proxy.scrollTo(new.map { "\($0.item)|\($0.name)" } ?? "all", anchor: .center) } }
        }
    }

    private func accountCard(title: String, subtitle: String, value: Double, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Text(Money.text(value)).font(.callout.weight(.semibold)).monospacedDigit().padding(.top, 4)
            }
            .frame(minWidth: 120, alignment: .leading)
            .padding(12)
            .background(selected ? AnyShapeStyle(Color.accentColor.opacity(0.18)) : AnyShapeStyle(.quaternary.opacity(0.5)), in: .rect(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(selected ? Color.accentColor : .clear, lineWidth: 1.5) }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func cashRow(sample: Bool, scope: PortfolioSnapshot) -> some View {
        let loan = sample ? nil : scope.marginLoan
        let cash: Double = sample ? SamplePortfolio.cash(account: sampleAccount) : scope.cash - (loan ?? 0)
        return VStack(spacing: 10) {
            HStack {
                Text("Cash").font(.subheadline.weight(.semibold))
                Spacer()
                Text(Money.text(cash)).font(.subheadline).monospacedDigit()
            }
            if let loan {
                // The account value already nets this out; it is listed so the cash above isn't mistaken for spendable equity.
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Margin loan").font(.subheadline.weight(.semibold))
                        Text("Already subtracted from your account value").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(Money.text(loan)).font(.subheadline).monospacedDigit().foregroundStyle(.red)
                }
            }
        }
        .padding(14)
        .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 16))
    }

    // MARK: Holdings

    @ViewBuilder private func section(_ title: String, _ lines: [HoldingLine]) -> some View {
        if !lines.isEmpty {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.title3.weight(.bold))
                Text("\(lines.count)").font(.subheadline).foregroundStyle(.secondary)
                Spacer()
                if lines.contains(where: { $0.dayDollars != nil || $0.estimatedMove != nil }) {
                    // Contracts that haven't traded today count their estimated move since the last trade, marked ≈.
                    let total = lines.compactMap { $0.dayDollars ?? $0.estimatedMove }.reduce(0, +)
                    let approximate = lines.contains { ($0.estimated && $0.dayDollars != nil) || ($0.dayDollars == nil && $0.estimatedMove != nil) }
                    Text("\(approximate ? "≈" : "")\(HomeFormat.dollars(total)) today").font(.footnote.weight(.semibold)).monospacedDigit().foregroundStyle(HomeFormat.tint(total))
                }
            }
            .padding(.bottom, 8)
            ForEach(lines) { line in
                VStack(spacing: 0) {
                    row(line)
                    if line.id != lines.last?.id { Divider() }
                }
            }
            Color.clear.frame(height: 22)
        }
    }

    private func row(_ line: HoldingLine) -> some View {
        let content = HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    Text(line.title).font(.body.weight(.semibold)).lineLimit(1)
                    if line.urgent { Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange) }
                }
                Text(line.detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 5) {
                Text(line.value.map { (line.valueEstimated ? "≈" : "") + Money.text($0) } ?? "—").font(.body.weight(.semibold)).monospacedDigit()
                pill(line)
            }
        }
        .padding(.vertical, 12)
        .contentShape(.rect)
        return NavigationLink(value: MarketSymbol(id: line.symbol)) { content }.buttonStyle(.plain)
    }

    @ViewBuilder private func pill(_ line: HoldingLine) -> some View {
        if let dollars = line.dayDollars {
            let text = (line.estimated ? "≈" : "") + (line.dayPercent.map { HomeFormat.percent($0) } ?? HomeFormat.dollars(dollars))
            Text(text).modifier(ChangePill(tint: HomeFormat.tint(dollars)))
        } else if let fallback = line.fallback {
            Text(fallback).modifier(ChangePill(tint: HomeFormat.tint(line.fallbackTint)))
        } else {
            Text("—").modifier(ChangePill(tint: .secondary))
        }
    }

    // MARK: Live prices

    private func refreshQuotes() async {
        guard scenePhase == .active, navigator.tab == .portfolio, !isSample else { return }
        while !Task.isCancelled {
            async let b: Void = board.refresh(quotes: HomeSymbols.quoted, sparks: [])
            async let h: Void = held.refresh(store.snapshot.positions)
            _ = await (b, h)
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
        }
    }
}

private struct HoldingLine: Identifiable {
    let id: String
    let symbol: String
    let title: String
    let detail: String
    let value: Double?
    /// Today's change in dollars, nil when unavailable rather than zero.
    let dayDollars: Double?
    let dayPercent: Double?
    /// Shown instead of today's change when it is unavailable, such as the total gain on an option that hasn't traded today.
    var fallback: String?
    var fallbackTint: Double?
    let isOption: Bool
    var urgent = false
    /// The change is estimated from a tracking fund rather than the holding's own price.
    var estimated = false
    /// The value is a model estimate at the underlying's current price.
    var valueEstimated = false
    var estimatedMove: Double? = nil
}

private struct ChangePill: ViewModifier {
    let tint: Color
    func body(content: Content) -> some View {
        content
            .font(.footnote.weight(.semibold)).monospacedDigit()
            .foregroundStyle(tint)
            .padding(.horizontal, 9).padding(.vertical, 4)
            .background(tint.opacity(0.16), in: .capsule)
    }
}

/// Invented numbers for the empty state. Deterministic, and never written to the portfolio store.
private enum SamplePortfolio {
    enum Range: String, CaseIterable, Identifiable {
        case day = "1D", week = "1W", month = "1M", quarter = "3M", year = "1Y", all = "ALL"
        var id: Self { self }
        var caption: String {
            switch self {
            case .day: "Today"
            case .week: "Past week"
            case .month: "Past month"
            case .quarter: "Past 3 months"
            case .year: "Past year"
            case .all: "All time"
            }
        }
        var days: Double { switch self { case .day: 1; case .week: 7; case .month: 30; case .quarter: 90; case .year: 365; case .all: 730 } }
        var points: Int { switch self { case .day: 78; case .week: 70; case .month: 60; case .quarter: 90; case .year: 120; case .all: 150 } }
        var move: Double { switch self { case .day: 0.009; case .week: 0.021; case .month: 0.048; case .quarter: 0.095; case .year: 0.21; case .all: 0.44 } }
    }

    struct Point: Identifiable { let id: Int; let date: Date; let value: Double }

    struct Stock { let symbol: String; let name: String; let shares: Double; let price: Double; let dayPercent: Double; let account: Int }
    struct Option { let symbol: String; let title: String; let contracts: Double; let mark: Double; let dayPercent: Double; let totalGain: Double; let days: Int; let account: Int }

    static let accountNames = ["Individual ••1234", "Roth IRA ••9012"]
    static let institutions = ["Fidelity", "SoFi"]
    private static let cashByAccount = [3_250.0, 1_250.0]

    static let stocks: [Stock] = [
        Stock(symbol: "NVDA", name: "NVIDIA", shares: 40, price: 182.4, dayPercent: 2.4, account: 0),
        Stock(symbol: "AAPL", name: "Apple", shares: 30, price: 231.1, dayPercent: 0.6, account: 0),
        Stock(symbol: "MSFT", name: "Microsoft", shares: 14, price: 428.7, dayPercent: -0.3, account: 0),
        Stock(symbol: "AMZN", name: "Amazon", shares: 22, price: 214.5, dayPercent: 1.1, account: 0),
        Stock(symbol: "GOOGL", name: "Alphabet", shares: 25, price: 176.2, dayPercent: -0.8, account: 0),
        Stock(symbol: "TSLA", name: "Tesla", shares: 12, price: 342.9, dayPercent: -2.1, account: 0),
        Stock(symbol: "VOO", name: "Vanguard S&P 500 ETF", shares: 18, price: 578.3, dayPercent: 0.4, account: 1),
        Stock(symbol: "VTI", name: "Vanguard Total Stock Market", shares: 30, price: 289.6, dayPercent: 0.3, account: 1),
        Stock(symbol: "QQQ", name: "Invesco QQQ", shares: 10, price: 512.2, dayPercent: 0.9, account: 1),
        Stock(symbol: "AMD", name: "Advanced Micro Devices", shares: 35, price: 154.8, dayPercent: 3.2, account: 1),
        Stock(symbol: "PLTR", name: "Palantir", shares: 60, price: 79.4, dayPercent: -1.6, account: 1),
        Stock(symbol: "SOFI", name: "SoFi Technologies", shares: 120, price: 17.9, dayPercent: 1.8, account: 1),
    ]

    static let options: [Option] = [
        Option(symbol: "SPY", title: "SPY $734 Call", contracts: 1, mark: 1.16, dayPercent: -8.2, totalGain: -95.66, days: 4, account: 0),
        Option(symbol: "DELL", title: "DELL $370 Call", contracts: 1, mark: 0.16, dayPercent: -12.5, totalGain: -209.05, days: 9, account: 0),
        Option(symbol: "NVDA", title: "NVDA $200 Call", contracts: 2, mark: 3.40, dayPercent: 6.3, totalGain: 180, days: 23, account: 1),
        Option(symbol: "AMD", title: "AMD $170 Call", contracts: 3, mark: 2.05, dayPercent: 9.7, totalGain: 95, days: 37, account: 1),
    ]

    private static func inScope(_ account: Int?, _ item: Int) -> Bool { account == nil || account == item }

    static func lines(account: Int?) -> [HoldingLine] {
        let stockLines = stocks.filter { inScope(account, $0.account) }.map { stock -> HoldingLine in
            let value = stock.shares * stock.price
            return HoldingLine(id: "sample-\(stock.symbol)", symbol: stock.symbol, title: stock.symbol,
                               detail: "\(stock.shares.formatted(.number.precision(.fractionLength(0...2)))) sh · \(stock.name)", value: value,
                               dayDollars: value * stock.dayPercent / 100 / (1 + stock.dayPercent / 100), dayPercent: stock.dayPercent,
                               isOption: false)
        }
        let optionLines = options.filter { inScope(account, $0.account) }.map { option -> HoldingLine in
            let value = option.mark * 100 * option.contracts
            return HoldingLine(id: "sample-\(option.title)", symbol: option.symbol, title: option.title,
                               detail: "\(option.contracts.formatted(.number.precision(.fractionLength(0...2)))) ct · \(option.days) DTE", value: value,
                               dayDollars: value * option.dayPercent / 100 / (1 + option.dayPercent / 100), dayPercent: option.dayPercent,
                               isOption: true, urgent: option.days <= 7)
        }
        return stockLines.sorted { ($0.value ?? 0) > ($1.value ?? 0) } + optionLines
    }

    static func cash(account: Int?) -> Double {
        cashByAccount.indices.filter { inScope(account, $0) }.map { cashByAccount[$0] }.reduce(0, +)
    }

    static func total(account: Int?) -> Double {
        lines(account: account).compactMap(\.value).reduce(cash(account: account), +)
    }

    static func series(range: Range, end: Double, seed: Double) -> [Point] {
        let start = Date.now.addingTimeInterval(-range.days * 86_400)
        let count = range.points
        let base = end / (1 + range.move)
        return (0..<count).map { index in
            let progress = Double(index) / Double(count - 1)
            let wobble = sin(Double(index) * (0.7 + seed * 0.13) + seed) * 0.004 + sin(Double(index) * (0.23 + seed * 0.05) + 1 + seed * 2) * 0.006
            let value = index == count - 1 ? end : base * (1 + range.move * progress + wobble * (1 - progress * 0.3))
            return Point(id: index, date: start.addingTimeInterval(range.days * 86_400 * progress), value: value)
        }
    }
}
