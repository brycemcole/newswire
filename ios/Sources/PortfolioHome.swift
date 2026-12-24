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
    @State private var skyScroll = SkyScroll()
    @AppStorage("portfolioHoldingSort") private var sort = HoldingSort.value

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
                               isOption: isOption, urgent: row.urgent, estimated: row.proxy != nil || row.dayEstimated, valueEstimated: row.valueEstimated,
                               estimatedMove: row.estimatedMove)
        }
    }

    /// Margin is leverage, not a holding: the page values what is owned and leaves the loan out, adding back what the brokerage subtracted.
    private func marginAddBack(_ snapshot: PortfolioSnapshot) -> Double { -(snapshot.marginLoan ?? 0) }

    private func grossValue(_ entry: PortfolioAccount) -> Double {
        let loan = store.snapshot.accountBalances?.first { $0.itemID == entry.id.item && $0.accountID == entry.id.name }?.cashValue.map { min($0, 0) } ?? 0
        return (entry.reportedValue ?? entry.positions.compactMap(\.value).reduce(0, +)) - loan
    }

    private func liveToday(snapshot: PortfolioSnapshot, rows: [PositionMoversCard.Row]) -> LiveDayChange? {
        guard let total = LiveDayChange.total(rows) else { return nil }
        return LiveDayChange(change: total.change, value: snapshot.totalValue + marginAddBack(snapshot) + LiveDayChange.adjustment(rows, positions: snapshot.positions),
                             estimated: total.estimated, partial: total.partial)
    }

    private func liveAdjustment(_ positions: [Position]) -> Double {
        LiveDayChange.adjustment(PositionMoversCard.rows(positions: positions, quotes: board.quotes, options: held.quotes, now: .now, snapshot: store.snapshot), positions: positions)
    }

    // MARK: Body

    var body: some View {
        let currentAccounts = accounts
        let sample = currentAccounts.isEmpty && store.snapshot.cash == 0
        let positions = selectedPositions(in: currentAccounts)
        let scopeSnapshot = overviewSnapshot(in: currentAccounts)
        let computedRows: [PositionMoversCard.Row] = sample ? [] : {
            _ = store.snapshot.updated
            return PositionMoversCard.rows(positions: positions, quotes: board.quotes, options: held.quotes, now: .now, snapshot: scopeSnapshot)
        }()
        let allRows: [PositionMoversCard.Row] = sample ? [] : (account == nil
            ? computedRows
            : PositionMoversCard.rows(positions: store.snapshot.positions, quotes: board.quotes, options: held.quotes, now: .now, snapshot: store.snapshot))
        let allLiveAdjustment: Double = sample ? 0 : LiveDayChange.adjustment(allRows, positions: store.snapshot.positions)
        let today = sample ? nil : liveToday(snapshot: scopeSnapshot, rows: computedRows)
        let lines = sample ? SamplePortfolio.lines(account: sampleAccount) : self.lines(from: computedRows, positions: positions)
        let stockLines = sorted(lines.filter { !$0.isOption })
        let optionLines = lines.filter(\.isOption).sorted { $0.urgent && !$1.urgent }
        let cashScope = account == nil ? store.snapshot : scopeSnapshot
        let cash: Double = sample ? SamplePortfolio.cash(account: sampleAccount) : cashScope.cash + marginAddBack(cashScope)

        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 28) {
                    VStack(alignment: .leading, spacing: 18) {
                        if sample { sampleBanner }
                        if !sample, let warning = syncWarning {
                            Label(warning, systemImage: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(.orange)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                        } else if !sample, let updated = store.snapshot.updated {
                            Text("Synced \(updated.formatted(.relative(presentation: .named)))")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        header(sample: sample, accounts: currentAccounts, snapshot: scopeSnapshot, liveToday: today)
                    }
                    movers(lines)
                    allocation(lines: lines, cash: cash)
                    holdings("Stocks & ETFs", stockLines, sortable: true)
                    holdings("Options", optionLines, sortable: false)
                    if lines.isEmpty && !sample {
                        ContentUnavailableView("No open positions", systemImage: "chart.pie",
                                               description: Text("Cash and sale proceeds remain included in your account value."))
                    }
                    tools(sample: sample, accounts: account.flatMap { id in currentAccounts.first { $0.id == id }.map { [$0] } } ?? currentAccounts)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .background { TwilightSky(scroll: skyScroll, tab: .portfolio) }
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                min(max(geometry.contentOffset.y + geometry.contentInsets.top, 0), SkyScroll.fadeDistance)
            } action: { _, offset in
                skyScroll.offset = offset
            }
            .refreshable { if !sample { await store.sync() } }
            .navigationTitle(scopeTitle(sample: sample, accounts: currentAccounts))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarTitleMenu { scopeMenu(sample: sample, accounts: currentAccounts, allAdjustment: allLiveAdjustment) }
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
                    await store.reloadFromKeychain()
                    guard !Task.isCancelled else { return }
                }
                let snapshot = store.snapshot
                let needsSync = !currentAccounts.isEmpty && (snapshot.updated ?? .distantPast).timeIntervalSinceNow < -300
                async let syncTask: Void = { if needsSync { await store.sync() } }()
                async let proactiveTask: Void = ProactiveAgentStore.shared.ensureLoaded()
                _ = await (syncTask, proactiveTask)
            }
            .tabActiveTask(tab: .portfolio, id: "\(store.snapshot.updated?.timeIntervalSince1970 ?? 0)-\(sample)") {
                await refreshQuotes()
            }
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

    // MARK: Account scope

    private func scopeTitle(sample: Bool, accounts: [PortfolioAccount]) -> String {
        if sample { return sampleAccount.map { SamplePortfolio.accountNames[$0] } ?? "All accounts" }
        if accounts.count <= 1 { return "Portfolio" }
        return account.flatMap { id in accounts.first { $0.id == id }?.name } ?? "All accounts"
    }

    /// The account switcher lives in the title, as in Mail and Photos, so the page starts with the money rather than a row of cards.
    @ViewBuilder private func scopeMenu(sample: Bool, accounts: [PortfolioAccount], allAdjustment: Double) -> some View {
        if sample {
            scopeOption("All accounts", "\(SamplePortfolio.accountNames.count) accounts", SamplePortfolio.total(account: nil), selected: sampleAccount == nil) { sampleAccount = nil }
            ForEach(SamplePortfolio.accountNames.indices, id: \.self) { index in
                scopeOption(SamplePortfolio.accountNames[index], SamplePortfolio.institutions[index], SamplePortfolio.total(account: index), selected: sampleAccount == index) { sampleAccount = index }
            }
        } else if accounts.count > 1 {
            scopeOption("All accounts", "\(accounts.count) accounts", store.snapshot.totalValue + marginAddBack(store.snapshot) + allAdjustment, selected: account == nil) { account = nil }
            ForEach(accounts) { entry in
                scopeOption(entry.name, entry.institution, grossValue(entry) + liveAdjustment(entry.positions), selected: account == entry.id) { account = entry.id }
            }
        }
    }

    private func scopeOption(_ title: String, _ subtitle: String, _ value: Double, selected: Bool, select: @escaping () -> Void) -> some View {
        Toggle(isOn: Binding(get: { selected }, set: { if $0 { select() } })) {
            Text(title)
            Text("\(subtitle) · \(Money.text(value))")
        }
    }

    // MARK: Header and chart

    @ViewBuilder private func header(sample: Bool, accounts: [PortfolioAccount], snapshot: PortfolioSnapshot, liveToday: LiveDayChange?) -> some View {
        if sample {
            sampleHeader
        } else {
            PortfolioOverview(snapshot: snapshot, title: account == nil ? "All accounts" : accounts.first { $0.id == account }?.institution ?? "Account",
                              accounts: account.flatMap { id in accounts.first { $0.id == id }.map { [$0] } } ?? accounts,
                              liveToday: liveToday, allAccounts: account == nil, showsFundingLink: false, marginAddBack: marginAddBack(snapshot))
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
        let low = series.map(\.value).min() ?? 0
        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(Money.text(shown.value))
                    .font(.system(.largeTitle, design: .rounded).weight(.bold)).monospacedDigit()
                    .numericTextTransition(value: shown.value)
                Text("\(HomeFormat.dollars(change)) (\(HomeFormat.percent(percent))) · \(sampleRange.caption)")
                    .font(.subheadline.weight(.medium)).monospacedDigit().foregroundStyle(tint)
            }
            Chart(series) { point in
                AreaMark(x: .value("Date", point.date), yStart: .value("Floor", low * 0.995), yEnd: .value("Value", point.value))
                    .interpolationMethod(.monotone)
                    .foregroundStyle(LinearGradient(colors: [tint.opacity(0.2), tint.opacity(0)], startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("Date", point.date), y: .value("Value", point.value))
                    .interpolationMethod(.monotone).foregroundStyle(tint).lineStyle(StrokeStyle(lineWidth: 2))
                if let selected, selected.id == point.id {
                    RuleMark(x: .value("Date", point.date)).foregroundStyle(.secondary.opacity(0.5))
                    PointMark(x: .value("Date", point.date), y: .value("Value", point.value)).foregroundStyle(tint)
                }
            }
            .chartXSelection(value: $selectedDate)
            .chartXAxis(.hidden).chartYAxis(.hidden)
            .chartYScale(domain: low * 0.995 ... (series.map(\.value).max() ?? 1) * 1.005)
            .frame(height: 180)
            GlassSegmentedPicker(options: SamplePortfolio.Range.allCases, selection: $sampleRange, title: \.rawValue, accessibilityTitle: \.caption)
        }
    }

    private var sampleBanner: some View {
        Button { showingSettings = true } label: {
            HStack(spacing: 10) {
                Image(systemName: "eye").foregroundStyle(.orange)
                Text("Sample portfolio. ").foregroundStyle(.primary) + Text("Link a brokerage to see your own.").foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .font(.footnote)
            .padding(.horizontal, 14).padding(.vertical, 11)
            .background(.orange.opacity(0.12), in: .rect(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    // MARK: Biggest moves

    /// The holdings that moved the portfolio most today, by dollars, so the reason for the headline change is one glance away.
    @ViewBuilder private func movers(_ lines: [HoldingLine]) -> some View {
        let moved = lines.filter { $0.dayDollars != nil }.sorted { abs($0.dayDollars!) > abs($1.dayDollars!) }.prefix(8)
        if moved.count >= 2 {
            VStack(alignment: .leading, spacing: 10) {
                HomeSectionHeader("Biggest moves today")
                ScrollView(.horizontal) {
                    GlassEffectContainer(spacing: 10) {
                        HStack(spacing: 10) {
                            ForEach(Array(moved)) { line in
                                NavigationLink(value: MarketSymbol(id: line.symbol)) { moverCard(line) }.buttonStyle(.plain)
                            }
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .scrollClipDisabled()
            }
        }
    }

    private func moverCard(_ line: HoldingLine) -> some View {
        let dollars = line.dayDollars ?? 0
        let prefix = line.estimated ? "≈" : ""
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Text(line.isOption ? line.title : line.symbol).font(.footnote.weight(.bold).monospaced()).lineLimit(1)
                if line.urgent { Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange) }
            }
            Text(prefix + HomeFormat.dollars(dollars))
                .font(.title3.weight(.semibold)).monospacedDigit()
                .foregroundStyle(HomeFormat.tint(dollars))
                .numericTextTransition(value: dollars)
                .lineLimit(1).minimumScaleFactor(0.7)
            Text(line.dayPercent.map { prefix + HomeFormat.percent($0) } ?? " ")
                .font(.caption.weight(.medium)).monospacedDigit().foregroundStyle(.secondary)
        }
        .padding(12)
        .frame(minWidth: 112, alignment: .leading)
        .contentShape(.rect(cornerRadius: 18))
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(line.isOption ? line.title : line.symbol), \(line.estimated ? "about " : "")\(HomeFormat.dollars(dollars)) today")
    }

    // MARK: Allocation

    private struct Slice: Identifiable {
        let id: String
        let name: String
        let value: Double
        let color: Color
    }

    private static let sliceColors: [Color] = [.blue, .teal, .indigo, .mint, .purple]

    private func slices(lines: [HoldingLine], cash: Double) -> [Slice] {
        var bySymbol: [String: Double] = [:]
        for line in lines where !line.isOption { if let value = line.value, value > 0 { bySymbol[line.symbol, default: 0] += value } }
        let ranked = bySymbol.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }
        var result = ranked.prefix(5).enumerated().map { Slice(id: $1.key, name: $1.key, value: $1.value, color: Self.sliceColors[$0]) }
        let rest = ranked.dropFirst(5).map(\.value).reduce(0, +)
        if rest > 0 { result.append(Slice(id: "other", name: "Other stocks", value: rest, color: Color(.systemGray2))) }
        let options = lines.filter(\.isOption).compactMap(\.value).filter { $0 > 0 }.reduce(0, +)
        if options > 0 { result.append(Slice(id: "options", name: "Options", value: options, color: .orange)) }
        if cash > 0 { result.append(Slice(id: "cash", name: "Cash", value: cash, color: Color(.systemGray4))) }
        return result
    }

    /// What the money is in: the largest holdings, everything else, options and cash, as shares of what is priced.
    @ViewBuilder private func allocation(lines: [HoldingLine], cash: Double) -> some View {
        let parts = slices(lines: lines, cash: cash)
        let total = parts.map(\.value).reduce(0, +)
        let unpriced = lines.filter { $0.value == nil }.count
        if total > 0 {
            VStack(alignment: .leading, spacing: 10) {
                HomeSectionHeader("Allocation")
                VStack(alignment: .leading, spacing: 14) {
                    GeometryReader { geometry in
                        let gaps = CGFloat(max(parts.count - 1, 0)) * 2
                        HStack(spacing: 2) {
                            ForEach(parts) { part in
                                Rectangle().fill(part.color)
                                    .frame(width: max((geometry.size.width - gaps) * part.value / total, 2))
                            }
                        }
                        .clipShape(.capsule)
                    }
                    .frame(height: 10)
                    .accessibilityHidden(true)
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 16, alignment: .leading), GridItem(.flexible(), alignment: .leading)], alignment: .leading, spacing: 8) {
                        ForEach(parts) { part in
                            HStack(spacing: 6) {
                                Circle().fill(part.color).frame(width: 8, height: 8)
                                Text(part.name).font(.subheadline).lineLimit(1)
                                Spacer(minLength: 4)
                                Text((part.value / total).formatted(.percent.precision(.fractionLength(part.value / total < 0.1 ? 1 : 0))))
                                    .font(.subheadline.weight(.medium)).monospacedDigit().foregroundStyle(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                    Divider()
                    HStack {
                        Text("Cash").font(.subheadline.weight(.semibold))
                        Spacer()
                        Text(Money.text(cash)).font(.subheadline).monospacedDigit()
                    }
                    .accessibilityElement(children: .combine)
                    if unpriced > 0 {
                        Text("\(unpriced) holding\(unpriced == 1 ? " has" : "s have") no current value and \(unpriced == 1 ? "isn't" : "aren't") included.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(16)
                .homeCard()
            }
        }
    }

    // MARK: Holdings

    private enum HoldingSort: String, CaseIterable, Identifiable {
        case value = "Value", move = "Today's move", symbol = "Symbol"
        var id: Self { self }
    }

    private func sorted(_ lines: [HoldingLine]) -> [HoldingLine] {
        switch sort {
        case .value: lines.sorted { ($0.value ?? -.infinity) > ($1.value ?? -.infinity) }
        case .move: lines.sorted { abs($0.dayDollars ?? 0) > abs($1.dayDollars ?? 0) }
        case .symbol: lines.sorted { $0.symbol < $1.symbol }
        }
    }

    @ViewBuilder private func holdings(_ title: String, _ lines: [HoldingLine], sortable: Bool) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(title).font(.title3.weight(.bold))
                    Text("\(lines.count)").font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    if lines.contains(where: { $0.dayDollars != nil || $0.estimatedMove != nil }) {
                        // Contracts that haven't traded today count their estimated move since the last trade, marked ≈.
                        let total = lines.compactMap { $0.dayDollars ?? $0.estimatedMove }.reduce(0, +)
                        let approximate = lines.contains { ($0.estimated && $0.dayDollars != nil) || ($0.dayDollars == nil && $0.estimatedMove != nil) }
                        Text("\(approximate ? "≈" : "")\(HomeFormat.dollars(total)) today").font(.footnote.weight(.semibold)).monospacedDigit().foregroundStyle(HomeFormat.tint(total))
                    }
                    if sortable {
                        Menu {
                            Picker("Sort by", selection: $sort) {
                                ForEach(HoldingSort.allCases) { Text($0.rawValue).tag($0) }
                            }
                        } label: {
                            Image(systemName: "arrow.up.arrow.down").font(.footnote.weight(.semibold))
                                .frame(width: 28, height: 28).contentShape(.rect)
                        }
                        .accessibilityLabel("Sort holdings, \(sort.rawValue)")
                    }
                }
                .padding(.horizontal, 4)
                VStack(spacing: 0) {
                    ForEach(lines) { line in
                        row(line)
                        if line.id != lines.last?.id { Divider().padding(.leading, 16) }
                    }
                }
                .homeCard()
            }
        }
    }

    private func row(_ line: HoldingLine) -> some View {
        let content = HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    Text(line.title).font(.body.weight(.semibold)).lineLimit(1)
                    if line.urgent { Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange).accessibilityLabel("Expires within a week") }
                }
                Text(line.detail).font(.caption).foregroundStyle(line.urgent ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary)).lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 5) {
                Text(line.value.map { (line.valueEstimated ? "≈" : "") + Money.text($0) } ?? "—").font(.body.weight(.semibold)).monospacedDigit()
                    .numericTextTransition(value: line.value)
                pill(line)
            }
        }
        .padding(.horizontal, 16)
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

    // MARK: Tools

    private var staleItems: [PlaidItem] { store.activeItems.filter { store.snapshot.isStale($0.id) } }

    private var syncWarning: String? {
        let scope = staleItems.filter { account == nil || $0.id == account?.item }
        guard !scope.isEmpty else { return nil }
        let known = scope.compactMap { item in store.snapshot.syncedAt(item: item.id).map { (item.institution, $0) } }
        let unknown = scope.filter { store.snapshot.syncedAt(item: $0.id) == nil }.map(\.institution)
        var parts: [String] = []
        if let oldest = known.map(\.1).min() {
            let names = known.map(\.0).joined(separator: ", ")
            parts.append("\(names) didn't refresh. Oldest retained values are from \(oldest.formatted(.relative(presentation: .named))).")
        }
        if !unknown.isEmpty {
            parts.append("\(unknown.joined(separator: ", ")) has no recorded successful sync time.")
        }
        return parts.joined(separator: " ")
    }

    private func tools(sample: Bool, accounts: [PortfolioAccount]) -> some View {
        let agent = ProactiveAgentStore.shared
        let desk = TradingDeskStore.shared
        return VStack(spacing: 0) {
            NavigationLink { TradingDeskView().dockClearance() } label: {
                toolRow("Predictions & Paper Desk", desk.compactSummary, icon: "chart.xyaxis.line", tint: .wireAccent)
            }
            Divider().padding(.leading, 52)
            NavigationLink { QuantForecastView(pushed: true).dockClearance() } label: {
                toolRow("Index Return Forecasts", "1d, 1w & 1m return distributions and volatility regime", icon: "waveform.path.ecg", tint: .wireAccent)
            }
            Divider().padding(.leading, 52)
            NavigationLink { ProactiveAgentView() } label: {
                toolRow("Proactive Agent", agent.compactSummary, icon: "shield.lefthalf.filled", tint: agent.atRiskThesisCount > 0 ? .orange : .wireAccent)
            }
            if !sample {
                Divider().padding(.leading, 52)
                NavigationLink {
                    if accounts.count == 1, let account = accounts.first, let history = account.history {
                        PortfolioHistoryView(account: account, history: history)
                    } else { PortfolioFundingView(accounts: accounts) }
                } label: {
                    toolRow("Funding & trades", "Deposits, withdrawals and past trades", icon: "arrow.left.arrow.right", tint: .wireAccent)
                }
            }
            Divider().padding(.leading, 52)
            Button { showingSettings = true } label: {
                toolRow("Brokerages & sync", sample ? "Link an account to replace the sample" : "Linked accounts, funding and refresh", icon: "building.columns", tint: .wireAccent)
            }
        }
        .buttonStyle(.plain)
        .homeCard()
    }

    private func toolRow(_ title: String, _ subtitle: String, icon: String, tint: Color) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).font(.body).foregroundStyle(tint).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .contentShape(.rect)
    }

    // MARK: Live prices

    private func refreshQuotes() async {
        guard !isSample else { return }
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
