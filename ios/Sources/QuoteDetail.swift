import Charts
import SwiftUI

struct MarketSymbol: Hashable, Identifiable {
    let id: String
}

enum MarketRecents {
    static let popular = ["SPY", "QQQ", "ES=F", "NQ=F", "CL=F", "GC=F", "BTC-USD", "^VIX"]
    static var all: [String] { UserDefaults.standard.stringArray(forKey: "marketRecents") ?? [] }

    static func add(_ symbol: String) {
        UserDefaults.standard.set(Array(([symbol] + all.filter { $0 != symbol }).prefix(8)), forKey: "marketRecents")
    }

    static func remove(_ symbol: String) {
        UserDefaults.standard.set(all.filter { $0 != symbol }, forKey: "marketRecents")
    }
}

nonisolated struct WatchEntry: Codable, Hashable, Sendable {
    let added: Date
    let price: Double

    func change(to price: Double) -> Double? { self.price > 0 ? price / self.price - 1 : nil }

    func caption(at price: Double) -> String? {
        change(to: price).map { "\(Money.percent($0)) since \(added.formatted(.dateTime.month(.abbreviated).day()))" }
    }
}

@Observable final class Watchlist {
    static let shared = Watchlist()
    private(set) var symbols: [String]
    private(set) var entries: [String: WatchEntry]

    private init() {
        symbols = UserDefaults.standard.stringArray(forKey: "watchlist") ?? MarketRecents.all
        entries = UserDefaults.standard.data(forKey: "watchlistEntries").flatMap { try? JSONDecoder().decode([String: WatchEntry].self, from: $0) } ?? [:]
    }

    func contains(_ symbol: String) -> Bool { symbols.contains(symbol) }

    func toggle(_ symbol: String, price: Double? = nil) {
        if contains(symbol) { return remove(symbol) }
        if let price, price > 0 { entries[symbol] = WatchEntry(added: .now, price: price) }
        save(symbols + [symbol])
    }

    func remove(_ symbol: String) {
        entries[symbol] = nil
        save(symbols.filter { $0 != symbol })
    }

    private func save(_ next: [String]) {
        symbols = next
        UserDefaults.standard.set(next, forKey: "watchlist")
        UserDefaults.standard.set(try? JSONEncoder().encode(entries), forKey: "watchlistEntries")
    }
}

@Observable final class QuoteModel {
    let symbol: String
    var range = ChartRange.day
    var live: MarketChart?
    var charts: [ChartRange: MarketChart] = [:]
    var summary: QuoteSummary?
    var error: String?
    var refreshWarning: String?
    var streaming = false
    private var tick: MarketTick?
    @ObservationIgnored private var chartsFetchedAt: [ChartRange: Date] = [:]

    init(symbol: String) {
        self.symbol = symbol
        self.live = MarketClient.peekChart(symbol, range: .day)
        self.summary = MarketClient.peekSummary(symbol)
        for range in ChartRange.allCases where range != .day {
            if let hit = MarketClient.peekChart(symbol, range: range) {
                self.charts[range] = hit
            }
        }
    }

    var chart: MarketChart? {
        guard range != .day else { return live }
        guard let chart = charts[range] else { return nil }
        guard range != .week, let live else { return chart }
        return chart.includingRecentActivity(from: live)
    }

    func refreshLive() async {
        if live == nil, let cached = await MarketClient.cachedChart(symbol, range: .day) {
            live = tick.flatMap { cached.chart.applying($0) } ?? cached.chart
        }
        do {
            let chart = try await MarketClient.chart(symbol, range: .day)
            live = tick.flatMap { chart.applying($0) } ?? chart
            error = nil
            refreshWarning = nil
        } catch is CancellationError {
        } catch {
            if live == nil {
                self.error = error.localizedDescription
            } else {
                refreshWarning = "Quote refresh failed — showing last received price."
            }
        }
    }

    func stream() async {
        var delay = 1.0
        while !Task.isCancelled {
            do {
                for try await tick in MarketStream.ticks(symbol) {
                    streaming = true
                    delay = 1
                    self.tick = tick
                    if let updated = live?.applying(tick) { live = updated }
                    if let updated = charts[.week]?.applying(tick, interval: 900) { charts[.week] = updated }
                    try await Task.sleep(for: .milliseconds(250))
                }
            } catch is CancellationError {
                break
            } catch {}
            streaming = false
            do { try await Task.sleep(for: .seconds(delay)) } catch { break }
            delay = min(delay * 2, 30)
        }
        streaming = false
    }

    func refreshRange() async {
        let range = range
        guard range != .day else { return }
        let ttl: TimeInterval = range == .week ? 55 : (MarketClock.isExtendedTrading() ? 300 : 30 * 60)
        if charts[range] == nil, let cached = await MarketClient.cachedChart(symbol, range: range) {
            charts[range] = range == .week ? tick.flatMap { cached.chart.applying($0, interval: 900) } ?? cached.chart : cached.chart
            chartsFetchedAt[range] = cached.fetchedAt
        }
        if charts[range] != nil, let fetched = chartsFetchedAt[range], Date.now.timeIntervalSince(fetched) < ttl {
            return
        }
        do {
            let chart = try await MarketClient.chart(symbol, range: range)
            charts[range] = range == .week ? tick.flatMap { chart.applying($0, interval: 900) } ?? chart : chart
            chartsFetchedAt[range] = .now
            refreshWarning = nil
        } catch is CancellationError {
        } catch {
            if charts[range] == nil {
                self.error = error.localizedDescription
            } else {
                refreshWarning = "Chart refresh failed — showing cached history."
            }
        }
    }

    /// Opportunistically warms 1W and 1M charts concurrently in the background so switching ranges feels instant.
    func prefetchAdjacentRanges() async {
        let sym = symbol
        let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 180 : 30 * 60
        let wanted = [ChartRange.week, ChartRange.month].filter { charts[$0] == nil }
        guard !wanted.isEmpty else { return }
        await withTaskGroup(of: (ChartRange, MarketChart, Date)?.self) { group in
            for next in wanted {
                group.addTask {
                    if let cached = await MarketClient.cachedChart(sym, range: next) {
                        if Date.now.timeIntervalSince(cached.fetchedAt) < ttl {
                            return (next, cached.chart, cached.fetchedAt)
                        }
                    }
                    guard !Task.isCancelled, let fresh = try? await MarketClient.chart(sym, range: next) else { return nil }
                    return (next, fresh, .now)
                }
            }
            for await result in group {
                guard let (next, chart, at) = result, !Task.isCancelled else { continue }
                if charts[next] == nil {
                    charts[next] = chart
                    chartsFetchedAt[next] = at
                }
            }
        }
    }

    func refreshSummary() async {
        if let found = try? await MarketClient.summary(symbol) { summary = found }
    }
}

/// The chart point under the finger. Views that only care whether a hold is in progress read `active`, which changes
/// twice per hold, so moving the finger redraws the header and crosshair but not the page around them.
@Observable final class Scrub {
    var index: Int?
    private(set) var active = false

    func set(_ new: Int?) {
        if index != new { index = new }
        if active != (new != nil) { active = new != nil }
    }
}

struct QuoteDetail: View {
    @State private var model: QuoteModel
    @State private var scrub = Scrub()
    @State private var news: QuoteNewsModel
    @State private var holding: MarketSymbol?
    @State private var showingOptions = false
    @State private var showingFilings = false
    @State private var showingEarnings = false
    @State private var previewFiling: URL?
    @State private var showingQuestions = false
    @State private var showingAlert = false
    @State private var showingTrading = false
    @State private var aboutExpanded = false
    @State private var statsExpanded = false
    @State private var page = QuotePage.overview
    @State private var pagesPinned = false
    @State private var navigationBottom: CGFloat = 0
    @State private var watchlist = Watchlist.shared
    /// The chart event whose dot was tapped; independent of scrubbing.
    @State private var pickedCatalyst: ChartCatalyst.Marker.ID?
    @State private var openedStory: Story?
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(symbol: String) {
        _model = State(initialValue: QuoteModel(symbol: symbol.uppercased()))
        _news = State(initialValue: QuoteNewsModel(symbol: symbol.uppercased()))
    }

    private var summary: QuoteSummary? { model.summary }
    private func chartMarkers(_ chart: MarketChart) -> [ChartCatalyst.Marker] {
        let events = ChartCatalyst.earnings(summary) + chart.events + news.catalysts
        let curated = ChartCatalyst.curated(events, chart: chart, range: model.range)
        return ChartCatalyst.mapped(curated.events, chart: chart, range: model.range)
    }
    private var symbol: String { model.symbol }
    private var dayMove: Double? {
        guard let live = model.live, let reference = live.previousClose, reference != 0 else { return nil }
        return live.price / reference - 1
    }
    private var name: String {
        summary?.text("price", "longName") ?? summary?.text("price", "shortName") ?? model.live?.name ?? symbol
    }
    private var yahooURL: URL {
        URL(string: "https://finance.yahoo.com/quote/\(symbol.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? symbol)")!
    }

    var body: some View {
        let markers = model.chart.map(chartMarkers) ?? []
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 20) {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                tagLine
                                Spacer()
                                if model.streaming { liveBadge.transition(.opacity) }
                            }
                            .animation(.easeOut(duration: 0.2), value: model.streaming)
                            if let chart = model.chart {
                                QuoteHeader(chart: chart, live: model.live, range: model.range, scrub: scrub)
                            }
                            if let warning = model.refreshWarning {
                                Label(warning, systemImage: "wifi.exclamationmark")
                                    .font(.caption)
                                    .foregroundStyle(.orange)
                            }
                        }
                        VStack(spacing: 12) {
                            hero(markers: markers)
                            rangePicker
                        }
                        if let chart = model.chart, let picked = markers.first(where: { $0.id == pickedCatalyst }) {
                            CatalystCard(events: markers.filter { $0.index == picked.index }.map(\.event), zone: chart.timeZone,
                                         open: { openedStory = $0 }, close: { pickedCatalyst = nil })
                        }
                        actions
                    }
                    VStack(spacing: 0) {
                        // Once scrolled past, the switcher moves into a top bar; this copy keeps its space so nothing jumps.
                        pagePicker
                            .padding(.vertical, 6)
                            .opacity(pagesPinned ? 0 : 1)
                            .accessibilityHidden(pagesPinned)
                        Color.clear.frame(height: 0).id("pageTop")
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { top in
                        pagesPinned = top <= navigationBottom + 0.5
                    }
                    pageContent
                    Link(destination: yahooURL) {
                        Label("Data from Yahoo Finance", systemImage: "arrow.up.right")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(20)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .safeAreaBar(edge: .top) {
                if pagesPinned {
                    pagePicker
                        .padding(.vertical, 6)
                        .padding(.horizontal, 20)
                        .frame(maxWidth: 760)
                }
            }
            .onChange(of: page) {
                // Keep the switcher where it was so a new page starts at its top instead of mid-scroll.
                if pagesPinned { proxy.scrollTo("pageTop", anchor: .top) }
            }
            #if DEBUG
            .task {
                guard CommandLine.arguments.contains("-quoteOverview") else { return }
                try? await Task.sleep(for: .seconds(6))
                proxy.scrollTo("pageTop", anchor: .top)
            }
            #endif
        }
        // Measured outside the switcher's own bar, so showing that bar can't move the line it's compared against.
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { navigationBottom = $0 }
        .modifier(ScrubScrollLock(scrub: scrub))
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
        .animation(.easeOut(duration: 0.2), value: summary != nil)
        .navigationTitle(name)
        .navigationSubtitle(symbol)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $holding) { QuoteDetail(symbol: $0.id) }
        .navigationDestination(isPresented: $showingOptions) { OptionChainView(symbol: symbol) }
        .navigationDestination(item: $previewFiling) { FilingReaderView(url: $0) }
        .navigationDestination(isPresented: $showingFilings) { DataScreen(route: DataRoute("sec/financials", ["symbol": symbol])).dockClearance() }
        .navigationDestination(isPresented: $showingTrading) { TradingDeskView(initialSymbol: symbol).dockClearance() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                let watching = watchlist.contains(symbol)
                Button { watchlist.toggle(symbol, price: model.live?.price) } label: {
                    Image(systemName: watching ? "star.fill" : "star")
                        .contentTransition(.symbolEffect(.replace))
                }
                .sensoryFeedback(.selection, trigger: watching)
                .accessibilityLabel(watching ? "Remove from watchlist" : "Add to watchlist")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    NavigationLink { PriceWatchView(initialSymbol: symbol) } label: { Label("Live price and target", systemImage: "waveform.path") }
                    ShareLink(item: yahooURL)
                } label: { Image(systemName: "ellipsis") }
                .accessibilityLabel("Stock actions")
            }
        }
        .sheet(isPresented: $showingEarnings) {
            EarningsHistoryView(symbol: symbol, currency: summary?.text("earnings", "financialCurrency") ?? "USD")
        }
        .sheet(isPresented: $showingAlert) { PriceAlertComposer(symbol: symbol) }
        .sheet(isPresented: $showingQuestions) {
            AskSheet(context: AskContext(symbol: symbol, name: name, price: model.live.map { $0.money($0.price) }))
        }
        .onAppear { MarketRecents.add(symbol) }
        .task(id: symbol) { await news.loadCatalysts() }
        .onChange(of: model.range) { pickedCatalyst = nil }
        .navigationDestination(item: $openedStory) { story in
            StoryDetail(story: story).environment(\.feedStore, FeedStore.shared)
        }
        .asksAbout(AskContext(symbol: symbol, name: name, price: model.live.map { $0.money($0.price) },
                              screen: "The quote page for \(symbol) (\(name))" + (model.live.map { ", showing a price of \($0.money($0.price))" } ?? "") + "."))
        #if DEBUG
        .task {
            if let index = CommandLine.arguments.firstIndex(of: "-chartRange"), let raw = CommandLine.arguments.dropFirst(index + 1).first, let range = ChartRange(rawValue: raw) { model.range = range }
            if let index = CommandLine.arguments.firstIndex(of: "-quotePage"), let raw = CommandLine.arguments.dropFirst(index + 1).first,
               let found = QuotePage.allCases.first(where: { $0.rawValue.lowercased() == raw.lowercased() }) {
                try? await Task.sleep(for: .seconds(2))
                page = found
            }
            if CommandLine.arguments.contains("-allStats") { statsExpanded = true }
            if let index = CommandLine.arguments.firstIndex(of: "-filing"), let raw = CommandLine.arguments.dropFirst(index + 1).first {
                try? await Task.sleep(for: .seconds(1))
                previewFiling = URL(string: raw)
            }
            if CommandLine.arguments.contains("-filings") {
                try? await Task.sleep(for: .seconds(1))
                showingFilings = true
            }
            if CommandLine.arguments.contains("-earningsHistory") { showingEarnings = true }
            if CommandLine.arguments.contains("-stockQuestions") {
                try? await Task.sleep(for: .seconds(1))
                showingQuestions = true
            }
            guard CommandLine.arguments.contains("-options"), OptionSymbol(symbol) == nil else { return }
            try? await Task.sleep(for: .seconds(1))
            showingOptions = true
        }
        #endif
        .task { await model.refreshSummary() }
        .task(priority: .utility) { await model.prefetchAdjacentRanges() }
        .task(id: phase == .active) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await model.refreshLive()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
        .task(id: phase == .active) {
            guard phase == .active else { return }
            await model.stream()
        }
        .task(id: "\(model.range.rawValue)|\(phase == .active)") {
            guard model.range != .day, phase == .active else { return }
            while !Task.isCancelled {
                await model.refreshRange()
                guard model.range == .week else { return }
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
    }

    private func hero(markers: [ChartCatalyst.Marker]) -> some View {
        Group {
            if let chart = model.chart {
                PriceChart(chart: chart, range: model.range, live: model.streaming && model.range == .day, scrub: scrub, markers: markers,
                           picked: pickedCatalyst) { pickedCatalyst = $0 == pickedCatalyst ? nil : $0 }
                    .id(model.range)
                    .transition(.opacity)
            } else if let error = model.error {
                ContentUnavailableView(error, systemImage: "chart.line.downtrend.xyaxis")
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(height: 260)
        .animation(.easeOut(duration: 0.2), value: model.chart == nil)
    }

    private var rangePicker: some View {
        GlassSegments(items: ChartRange.allCases, selection: $model.range, title: \.rawValue, accessibility: \.caption)
    }

    private var pagePicker: some View {
        GlassSegments(items: pages, selection: $page, title: \.rawValue, accessibility: \.rawValue)
    }

    /// Pages that have something to show for this instrument; Financials and Profile appear once the summary arrives.
    private var pages: [QuotePage] {
        var pages: [QuotePage] = [.overview, .news]
        guard let summary else { return pages }
        if summary.value("earnings", "earningsChart") != nil || summary.raw("summaryDetail", "trailingPE") != nil
            || summary.raw("financialData", "totalRevenue") != nil || summary.raw("summaryDetail", "dividendRate") != nil {
            pages.append(.financials)
        }
        if summary.text("assetProfile", "longBusinessSummary") != nil || summary.text("assetProfile", "description") != nil
            || summary.text("assetProfile", "sector") != nil || summary.value("fundProfile", "family") != nil
            || !(summary.value("topHoldings", "holdings")?.array ?? []).isEmpty {
            pages.append(.profile)
        }
        return pages
    }

    private var visiblePage: QuotePage { pages.contains(page) ? page : .overview }

    @ViewBuilder private var pageContent: some View {
        let price = model.live.map { $0.money($0.price) }
        let instrument = summary?.text("price", "quoteType") ?? model.live?.instrument
        switch visiblePage {
        case .overview:
            if NextDayStore.supports(symbol, instrument: instrument), let day = model.live, day.currency == "USD" {
                NextDaySection(symbol: symbol, isStock: instrument == "EQUITY", format: day.money)
            }
            HoldingSection(symbol: symbol, chart: model.live)
            StockDigestCard(name: name, move: dayMove, price: price, model: news)
            QuoteNewsSection(symbol: symbol, name: name, instrument: instrument, move: dayMove, price: price, model: news,
                             preview: 3, onShowAll: { page = .news })
            keyStats
            if let summary { analysts(summary) }
            SimulatorSection(symbol: symbol, price: model.live?.price, currency: model.live?.currency ?? "USD")
        case .news:
            QuoteNewsSection(symbol: symbol, name: name, instrument: instrument, move: dayMove, price: price, model: news)
        case .financials:
            if let summary { financialSections(summary) }
        case .profile:
            if let summary {
                about(summary)
                fund(summary)
            }
        }
    }

    private var actions: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                if let contract = OptionSymbol(symbol) {
                    actionTile(contract.underlying, systemImage: "arrow.up.forward") { holding = MarketSymbol(id: contract.underlying) }
                        .accessibilityLabel("Open underlying \(contract.underlying)")
                } else if ["EQUITY", "ETF", "INDEX"].contains(summary?.text("price", "quoteType") ?? model.live?.instrument) {
                    actionTile("Predict", systemImage: "chart.xyaxis.line") { showingTrading = true }
                        .accessibilityLabel("Forecast and paper trade \(symbol)")
                    actionTile("Options", systemImage: "list.bullet.rectangle") { showingOptions = true }
                }
                if summary?.text("price", "quoteType") == "EQUITY", !symbol.contains(".") {
                    actionTile("Filings", systemImage: "doc.text.magnifyingglass") { showingFilings = true }
                }
                actionTile("Alert", systemImage: "bell") { showingAlert = true }
                    .accessibilityLabel("Set price alert")
                actionTile("Ask", systemImage: "bubble.left.and.text.bubble.right") { showingQuestions = true }
                    .accessibilityLabel("Ask about \(symbol)")
            }
        }
        .animation(.easeOut(duration: 0.2), value: summary != nil)
    }

    private func actionTile(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: systemImage).font(.body.weight(.medium)).frame(height: 22)
                Text(title).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, minHeight: 58)
            .contentShape(.rect(cornerRadius: 18))
            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))
        }
        .buttonStyle(.plain)
    }

    private var liveBadge: some View {
        HStack(spacing: 5) {
            Image(systemName: "circle.fill")
                .font(.system(size: 6))
                .foregroundStyle(.green)
                .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
            Text("Live")
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.secondary)
        .accessibilityLabel("Streaming live prices")
    }

    private var tagLine: some View {
        let exchange = summary?.text("price", "exchangeName") ?? model.live?.exchange
        let kind: String? = switch summary?.text("price", "quoteType") ?? model.live?.instrument {
        case "EQUITY": "Stock"
        case "ETF": "ETF"
        case "FUTURE": "Future"
        case "CRYPTOCURRENCY": "Crypto"
        case "INDEX": "Index"
        case "CURRENCY": "Currency"
        case "MUTUALFUND": "Fund"
        case let other: other?.capitalized
        }
        let detail = summary?.text("assetProfile", "industryDisp") ?? summary?.text("assetProfile", "industry")
            ?? summary?.text("defaultKeyStatistics", "category") ?? kind
        let currency = model.live?.currency == "USD" ? nil : model.live?.currency
        return Text([detail, exchange, currency].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }

    /// The numbers people check first lead; everything else waits behind "Show all".
    @ViewBuilder
    private var keyStats: some View {
        let summary = summary
        let day = model.live
        let all = stats([
            ("Open", summary?.text("summaryDetail", "open") ?? day?.open.map { day!.money($0) }),
            ("High", summary?.text("summaryDetail", "dayHigh") ?? day?.dayHigh.map { day!.money($0) }),
            ("Low", summary?.text("summaryDetail", "dayLow") ?? day?.dayLow.map { day!.money($0) }),
            ("Volume", summary?.text("summaryDetail", "volume") ?? day?.volume.map { $0.formatted(.number.notation(.compactName)) }),
            ("Market cap", summary?.text("summaryDetail", "marketCap") ?? summary?.text("price", "marketCap")),
            ("P/E", summary?.text("summaryDetail", "trailingPE")),
            ("Open interest", summary?.text("summaryDetail", "openInterest")),
            ("Expires", summary?.day("summaryDetail", "expireDate")),
            ("24h volume", summary?.text("summaryDetail", "volume24Hr")),
            ("Circulating", summary?.text("summaryDetail", "circulatingSupply")),
            ("Prev close", summary?.text("summaryDetail", "previousClose") ?? day?.previousClose.map { day!.money($0) }),
            ("Avg volume", summary?.text("summaryDetail", "averageVolume")),
            ("Yield", summary?.text("summaryDetail", "dividendYield") ?? summary?.text("summaryDetail", "yield")),
            ("Bid", quote("bid", "bidSize")),
            ("Ask", quote("ask", "askSize")),
            ("Beta", summary?.text("summaryDetail", "beta")),
            ("52W change", summary?.text("defaultKeyStatistics", "52WeekChange")),
            ("50-day avg", summary?.text("summaryDetail", "fiftyDayAverage")),
            ("200-day avg", summary?.text("summaryDetail", "twoHundredDayAverage")),
            ("Max supply", summary?.text("summaryDetail", "maxSupply")),
            ("All-time high", summary?.text("summaryDetail", "allTimeHigh")),
        ])
        let low = summary?.raw("summaryDetail", "fiftyTwoWeekLow") ?? day?.yearLow
        let high = summary?.raw("summaryDetail", "fiftyTwoWeekHigh") ?? day?.yearHigh
        if !all.isEmpty || low != nil {
            QuoteSection("Key stats") {
                StatGrid(stats: statsExpanded ? all : Array(all.prefix(6)), notes: tradingNotes, columns: 3)
                if let low, let high, let price = day?.price, let day {
                    RangeBar(title: "52-week range", low: low, high: high, value: price, format: day.money)
                        .padding(.top, 4)
                }
                if all.count > 6 {
                    Button(statsExpanded ? "Show fewer" : "Show all \(all.count) stats") {
                        withAnimation(.easeOut(duration: 0.2)) { statsExpanded.toggle() }
                    }
                    .font(.subheadline.weight(.semibold))
                    .tint(Color.wireAccent)
                    .frame(minHeight: 36)
                }
            }
        }
    }

    private var tradingNotes: [String: StatNote] {
        var notes: [String: StatNote] = [:]
        let price = model.live?.price
        func relative(_ base: Double?) -> Double? {
            guard let price, let base, base > 0 else { return nil }
            return price / base - 1
        }
        func percent(_ value: Double) -> String { QuoteFormat.percent(value * 100) }
        if let open = summary?.raw("summaryDetail", "open") ?? model.live?.open,
           let close = summary?.raw("summaryDetail", "previousClose") ?? model.live?.previousClose, close > 0 {
            let gap = open / close - 1
            notes["Open"] = StatNote(text: "\(percent(gap)) gap", tint: QuoteFormat.color(gap))
        }
        if let volume = summary?.raw("summaryDetail", "volume") ?? model.live?.volume,
           let average = summary?.raw("summaryDetail", "averageVolume"), average > 0 {
            let ratio = volume / average
            let text = ratio.formatted(.number.precision(.fractionLength(ratio >= 10 ? 0 : 1)))
            notes["Volume"] = StatNote(text: "\(ratio >= 1 ? "▲" : "▼") \(text)× avg", tint: ratio >= 1.5 ? .orange : .secondary)
        }
        if let move = dayMove, move > -1, let cap = summary?.raw("summaryDetail", "marketCap") ?? summary?.raw("price", "marketCap") {
            let change = cap - cap / (1 + move)
            let amount = abs(change).formatted(.number.notation(.compactName).precision(.fractionLength(0...1)))
            notes["Market cap"] = StatNote(text: "\(change > 0 ? "+" : change < 0 ? "−" : "")\(amount) today", tint: QuoteFormat.color(change))
        }
        if let index = summary?.raw("defaultKeyStatistics", "SandP52WeekChange"),
           let change = summary?.raw("defaultKeyStatistics", "52WeekChange") {
            let lead = change - index
            notes["52W change"] = StatNote(text: "\(percent(lead)) vs S&P", tint: QuoteFormat.color(lead))
        }
        for (label, key) in [("50-day avg", "fiftyDayAverage"), ("200-day avg", "twoHundredDayAverage")] {
            if let move = relative(summary?.raw("summaryDetail", key)) {
                notes[label] = StatNote(text: "Price \(percent(move))", tint: QuoteFormat.color(move))
            }
        }
        if let move = relative(summary?.raw("summaryDetail", "allTimeHigh")) {
            notes["All-time high"] = StatNote(text: "\(percent(move)) from high", tint: QuoteFormat.color(move))
        }
        return notes
    }

    @ViewBuilder
    private func financialSections(_ summary: QuoteSummary) -> some View {
        Group {
            earnings(summary)
            let valuation = stats([
                ("P/E (TTM)", summary.text("summaryDetail", "trailingPE")),
                ("Forward P/E", summary.text("summaryDetail", "forwardPE") ?? summary.text("defaultKeyStatistics", "forwardPE")),
                ("PEG ratio", summary.text("defaultKeyStatistics", "pegRatio")),
                ("Price/sales", summary.text("summaryDetail", "priceToSalesTrailing12Months")),
                ("Price/book", summary.text("defaultKeyStatistics", "priceToBook")),
                ("EPS (TTM)", summary.text("defaultKeyStatistics", "trailingEps")),
                ("Forward EPS", summary.text("defaultKeyStatistics", "forwardEps")),
                ("Book value", summary.text("defaultKeyStatistics", "bookValue")),
                ("Enterprise value", summary.text("defaultKeyStatistics", "enterpriseValue")),
                ("EV/revenue", summary.text("defaultKeyStatistics", "enterpriseToRevenue")),
                ("EV/EBITDA", summary.text("defaultKeyStatistics", "enterpriseToEbitda")),
            ])
            if !valuation.isEmpty { QuoteSection("Valuation") { StatGrid(stats: valuation) } }
            let financials = stats([
                ("Revenue (TTM)", summary.text("financialData", "totalRevenue")),
                ("Revenue growth", summary.text("financialData", "revenueGrowth")),
                ("Earnings growth", summary.text("financialData", "earningsGrowth")),
                ("Gross margin", summary.text("financialData", "grossMargins")),
                ("Operating margin", summary.text("financialData", "operatingMargins")),
                ("Profit margin", summary.text("financialData", "profitMargins")),
                ("EBITDA", summary.text("financialData", "ebitda")),
                ("Net income", summary.text("defaultKeyStatistics", "netIncomeToCommon")),
                ("Free cash flow", summary.text("financialData", "freeCashflow")),
                ("Operating cash", summary.text("financialData", "operatingCashflow")),
                ("Cash", summary.text("financialData", "totalCash")),
                ("Debt", summary.text("financialData", "totalDebt")),
                ("Debt/equity", summary.text("financialData", "debtToEquity")),
                ("Current ratio", summary.text("financialData", "currentRatio")),
                ("Return on equity", summary.text("financialData", "returnOnEquity")),
                ("Return on assets", summary.text("financialData", "returnOnAssets")),
            ])
            if !financials.isEmpty { QuoteSection("Financials") { StatGrid(stats: financials) } }
            let dividends = stats([
                ("Dividend", summary.text("summaryDetail", "dividendRate")),
                ("Yield", summary.text("summaryDetail", "dividendYield")),
                ("Ex-dividend", summary.day("summaryDetail", "exDividendDate")),
                ("Pay date", summary.day("calendarEvents", "dividendDate")),
                ("Payout ratio", summary.text("summaryDetail", "payoutRatio")),
                ("5Y avg yield", summary.text("summaryDetail", "fiveYearAvgDividendYield").map { $0 + "%" }),
                ("Last split", summary.text("defaultKeyStatistics", "lastSplitFactor").map { factor in
                    [factor, summary.day("defaultKeyStatistics", "lastSplitDate")].compactMap { $0 }.joined(separator: ", ")
                }),
            ])
            if summary.raw("summaryDetail", "dividendRate") != nil || summary.text("defaultKeyStatistics", "lastSplitFactor") != nil {
                QuoteSection("Dividends & splits") { StatGrid(stats: dividends) }
            }
            let ownership = stats([
                ("Shares out", summary.text("defaultKeyStatistics", "sharesOutstanding")),
                ("Float", summary.text("defaultKeyStatistics", "floatShares")),
                ("Insiders", summary.text("defaultKeyStatistics", "heldPercentInsiders")),
                ("Institutions", summary.text("defaultKeyStatistics", "heldPercentInstitutions")),
                ("Short % float", summary.text("defaultKeyStatistics", "shortPercentOfFloat")),
                ("Short ratio", summary.text("defaultKeyStatistics", "shortRatio")),
                ("Shares short", summary.text("defaultKeyStatistics", "sharesShort")),
                ("Short as of", summary.day("defaultKeyStatistics", "dateShortInterest")),
            ])
            if !ownership.isEmpty { QuoteSection("Ownership & short interest") { StatGrid(stats: ownership) } }
        }
    }

    @ViewBuilder
    private func analysts(_ summary: QuoteSummary) -> some View {
        let key = summary.text("financialData", "recommendationKey")
        let trend = summary.value("recommendationTrend", "trend")?.array.first
        let low = summary.raw("financialData", "targetLowPrice")
        let high = summary.raw("financialData", "targetHighPrice")
        if key != nil && key != "none" || trend != nil {
            QuoteSection("Analysts") {
                if let key, key != "none" {
                    HStack(alignment: .firstTextBaseline) {
                        Text(key.replacingOccurrences(of: "_", with: " ").capitalized).font(.title2.weight(.bold))
                        if let mean = summary.text("financialData", "recommendationMean") {
                            Text("\(mean) / 5").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).monospacedDigit()
                        }
                        Spacer()
                        if let count = summary.text("financialData", "numberOfAnalystOpinions") {
                            Text("\(count) analysts").font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
                if let trend { RecommendationBar(trend: trend) }
                if let low, let high, let price = model.live?.price, let day = model.live {
                    RangeBar(title: "Price target", low: low, high: high, value: price, mark: summary.raw("financialData", "targetMeanPrice"), format: day.money)
                }
            }
        }
    }

    private func mergedQuarters(_ summary: QuoteSummary, financials: [String: YValue]) -> ([EarningsQuarter], (date: Date, actual: Double, estimate: Double?, surprise: Double?)?) {
        var quarters = (summary.value("earnings", "earningsChart")?["quarterly"]?.array ?? []).compactMap { item in
            EarningsQuarter(item, financials: item["date"]?.text.flatMap { financials[$0] })
        }
        let history = (summary.value("earningsHistory", "history")?.array ?? []).compactMap { item -> (date: Date, actual: Double, estimate: Double?, surprise: Double?)? in
            guard let date = item["quarter"]?.date, let actual = item["epsActual"]?.raw else { return nil }
            return (date, actual, item["epsEstimate"]?.raw, item["surprisePercent"]?.raw)
        }.sorted { $0.date < $1.date }
        let latest = history.last
        if let latest, quarters.last.map({ $0.reported.map { latest.date > $0 } ?? true }) ?? false {
            var utc = Calendar(identifier: .gregorian)
            utc.timeZone = TimeZone(identifier: "UTC")!
            let month = utc.component(.month, from: latest.date)
            let label = "\((month - 1) / 3 + 1)Q\(utc.component(.year, from: latest.date))"
            if !quarters.contains(where: { $0.id == label }) {
                quarters.append(EarningsQuarter(id: label, actual: latest.actual, estimate: latest.estimate,
                                                surprise: latest.surprise.map { String(format: "%.1f", $0 * 100) },
                                                fiscalQuarter: nil, reported: nil, revenue: nil, earnings: nil))
            }
        }
        return (quarters, latest)
    }

    private func withNext(_ quarters: [EarningsQuarter], calendar: YValue?) -> [EarningsQuarter] {
        guard let next = calendar?["earningsDate"]?.array.first?.date, next > Date.now.addingTimeInterval(-86_400),
              let estimate = calendar?["earningsAverage"]?.raw else { return quarters }
        var estimated = false
        if case .bool(true)? = calendar?["isEarningsDateEstimate"] { estimated = true }
        let upcoming = EarningsQuarter.Upcoming(date: next, estimated: estimated,
                                                range: span(calendar?["earningsLow"]?.text, calendar?["earningsHigh"]?.text),
                                                revenue: calendar?["revenueAverage"]?.text)
        return quarters + [EarningsQuarter(id: "Next", actual: nil, estimate: estimate, surprise: nil, fiscalQuarter: nil,
                                           reported: nil, revenue: nil, earnings: nil, upcoming: upcoming)]
    }

    @ViewBuilder
    private func earnings(_ summary: QuoteSummary) -> some View {
        let calendar = summary.value("calendarEvents", "earnings")
        let next = calendar?["earningsDate"]?.array.first?.date
        let financials = Dictionary((summary.value("earnings", "financialsChart")?["quarterly"]?.array ?? []).compactMap { item in
            item["date"]?.text.map { ($0, item) }
        }, uniquingKeysWith: { first, _ in first })
        let (merged, latest) = mergedQuarters(summary, financials: financials)
        let quarters = withNext(merged, calendar: calendar)
        let years = (summary.value("earnings", "financialsChart")?["yearly"]?.array ?? []).compactMap(FiscalYear.init)
        let currency = summary.text("earnings", "financialCurrency") ?? "USD"
        if next != nil || !quarters.isEmpty || !years.isEmpty {
            QuoteSection("Earnings") {
                let upcoming = stats([
                    ("Latest EPS", latest.map { item in
                        String(format: "%.2f", item.actual) + (item.estimate.map { String(format: " vs %.2f est.", $0) } ?? "")
                    }),
                    ("Latest quarter", latest.map { $0.date.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: TimeZone(identifier: "UTC")!)) }),
                    ("Next report", next.map { date in
                        date.formatted(date: .abbreviated, time: .omitted) + (calendar?["isEarningsDateEstimate"].map { if case .bool(true) = $0 { " (est.)" } else { "" } } ?? "")
                    }),
                    ("EPS estimate", calendar?["earningsAverage"]?.text),
                    ("EPS range", span(calendar?["earningsLow"]?.text, calendar?["earningsHigh"]?.text)),
                    ("Revenue estimate", calendar?["revenueAverage"]?.text),
                    ("Revenue range", span(calendar?["revenueLow"]?.text, calendar?["revenueHigh"]?.text)),
                ])
                if !upcoming.isEmpty { StatGrid(stats: upcoming) }
                if !quarters.isEmpty { EarningsChart(quarters: quarters, currency: currency) }
                if !years.isEmpty { AnnualChart(years: years, currency: currency) }
                Button { showingEarnings = true } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("All earnings & estimates").font(.subheadline.weight(.semibold))
                            Text("Quarterly, annual, revenue & EPS forecasts").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                    }
                    .frame(minHeight: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder
    private func fund(_ summary: QuoteSummary) -> some View {
        let details = stats([
            ("Category", summary.text("fundProfile", "categoryName")),
            ("Family", summary.text("fundProfile", "family") ?? summary.text("defaultKeyStatistics", "fundFamily")),
            ("Net assets", summary.text("defaultKeyStatistics", "totalAssets") ?? summary.text("summaryDetail", "totalAssets")),
            ("Yield", summary.text("defaultKeyStatistics", "yield") ?? summary.text("summaryDetail", "yield")),
            ("Expense ratio", summary.value("fundProfile", "feesExpensesInvestment")?["annualReportExpenseRatio"]?.text
                ?? summary.text("defaultKeyStatistics", "annualReportExpenseRatio")),
            ("YTD return", summary.text("defaultKeyStatistics", "ytdReturn")),
            ("3Y avg return", summary.text("defaultKeyStatistics", "threeYearAverageReturn")),
            ("5Y avg return", summary.text("defaultKeyStatistics", "fiveYearAverageReturn")),
            ("Beta (3Y)", summary.text("defaultKeyStatistics", "beta3Year")),
            ("Inception", summary.day("defaultKeyStatistics", "fundInceptionDate")),
        ])
        let holdings = summary.value("topHoldings", "holdings")?.array ?? []
        if summary.value("fundProfile", "family") != nil || !holdings.isEmpty {
            QuoteSection("Fund") { StatGrid(stats: details) }
        }
        if !holdings.isEmpty {
            QuoteSection("Top holdings") {
                let allocation = stats([
                    ("Stocks", summary.text("topHoldings", "stockPosition")),
                    ("Bonds", summary.text("topHoldings", "bondPosition")),
                    ("Cash", summary.text("topHoldings", "cashPosition")),
                    ("Other", summary.text("topHoldings", "otherPosition")),
                ])
                let top = holdings.compactMap { item -> (String, String, Double)? in
                    guard let symbol = item["symbol"]?.text, let weight = item["holdingPercent"]?.raw else { return nil }
                    return (symbol, item["holdingName"]?.text ?? symbol, weight)
                }
                let largest = top.map(\.2).max() ?? 1
                VStack(spacing: 0) {
                    ForEach(top, id: \.0) { symbol, title, weight in
                        Button { holding = MarketSymbol(id: symbol) } label: {
                            HStack(spacing: 12) {
                                Text(symbol).font(.subheadline.weight(.semibold).monospaced()).frame(width: 64, alignment: .leading)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(title).font(.subheadline).lineLimit(1)
                                    Capsule().fill(Color.wireAccent.opacity(0.7))
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .frame(height: 4)
                                        .scaleEffect(x: weight / largest, anchor: .leading)
                                }
                                Text(weight.formatted(.percent.precision(.fractionLength(2))))
                                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                            }
                            .frame(minHeight: 48)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
                if !allocation.isEmpty { StatGrid(stats: allocation) }
            }
        }
    }

    @ViewBuilder
    private func about(_ summary: QuoteSummary) -> some View {
        let text = summary.text("assetProfile", "longBusinessSummary") ?? summary.text("assetProfile", "description")
        let place = [summary.text("assetProfile", "city"), summary.text("assetProfile", "state"), summary.text("assetProfile", "country")]
            .compactMap { $0 }.joined(separator: ", ")
        let officers = summary.value("assetProfile", "companyOfficers")?.array ?? []
        let ceo = officers.first { $0["title"]?.text?.contains("CEO") == true }?["name"]?.text?
            .split(separator: " ").joined(separator: " ")
        let facts = stats([
            ("Sector", summary.text("assetProfile", "sectorDisp") ?? summary.text("assetProfile", "sector")),
            ("Industry", summary.text("assetProfile", "industryDisp") ?? summary.text("assetProfile", "industry")),
            ("Employees", summary.raw("assetProfile", "fullTimeEmployees").map { $0.formatted(.number) }),
            ("CEO", ceo),
            ("Headquarters", place.isEmpty ? nil : place),
        ])
        let website = summary.text("assetProfile", "website").flatMap(URL.init(string:))
        if text != nil || !facts.isEmpty {
            QuoteSection("About") {
                if let text {
                    Text(text)
                        .font(.subheadline)
                        .lineLimit(aboutExpanded ? nil : 4)
                        .fixedSize(horizontal: false, vertical: true)
                        .onTapGesture { withAnimation(.easeOut(duration: 0.2)) { aboutExpanded.toggle() } }
                        .accessibilityAddTraits(.isButton)
                        .accessibilityHint(aboutExpanded ? "Collapses the description" : "Expands the description")
                }
                StatGrid(stats: facts)
                if let website {
                    Link(destination: website) {
                        Label(website.host() ?? website.absoluteString, systemImage: "safari").font(.subheadline.weight(.semibold))
                    }
                    .tint(Color.wireAccent)
                }
            }
        }
    }

    private func stats(_ list: [(String, String?)]) -> [(String, String)] {
        list.compactMap { label, value in value.map { (label, $0) } }
    }

    private func span(_ low: String?, _ high: String?) -> String? {
        guard let low, let high else { return nil }
        return "\(low) – \(high)"
    }

    private func quote(_ price: String, _ size: String) -> String? {
        guard let value = summary?.raw("summaryDetail", price), value > 0, let text = summary?.text("summaryDetail", price) else { return nil }
        guard let count = summary?.raw("summaryDetail", size), count > 0 else { return text }
        return "\(text) × \(Int(count))"
    }
}

struct QuoteSection<Content: View>: View {
    let title: String?
    @ViewBuilder let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    init(@ViewBuilder content: () -> Content) {
        self.title = nil
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title.uppercased())
                    .font(.system(.caption, design: .monospaced).weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            content
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
    }
}

enum QuotePage: String, CaseIterable, Identifiable {
    case overview = "Overview", news = "News", financials = "Financials", profile = "Profile"
    var id: Self { self }
}

/// A capsule segmented control on glass, with the selection sliding between segments.
private struct GlassSegments<Item: Hashable>: View {
    let items: [Item]
    @Binding var selection: Item
    let title: (Item) -> String
    let accessibility: (Item) -> String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var namespace

    var body: some View {
        GlassEffectContainer {
            HStack(spacing: 0) {
                ForEach(items, id: \.self) { item in
                    let selected = selection == item
                    Button {
                        withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.32, bounce: 0.18)) { selection = item }
                    } label: {
                        Text(title(item))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(selected ? Color.primary : Color.secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .frame(maxWidth: .infinity, minHeight: 32)
                            .background {
                                if selected {
                                    Capsule().fill(.fill.secondary)
                                        .matchedGeometryEffect(id: "selection", in: namespace)
                                }
                            }
                            .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(accessibility(item))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(3)
            .glassEffect(.regular.interactive(), in: .capsule)
        }
        .sensoryFeedback(.selection, trigger: selection)
    }
}

struct StatNote {
    let text: String
    let tint: Color
}

struct StatGrid: View {
    let stats: [(String, String)]
    var notes: [String: StatNote] = [:]
    var columns = 2

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 16, alignment: .topLeading), count: columns), alignment: .leading, spacing: 14) {
            ForEach(stats, id: \.0) { label, value in
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                    Text(value).font(.subheadline.weight(.semibold)).monospacedDigit().lineLimit(2).minimumScaleFactor(0.85)
                    if let note = notes[label] {
                        Text(note.text).font(.caption.weight(.medium)).monospacedDigit().foregroundStyle(note.tint)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct RangeBar: View {
    let title: String
    let low: Double
    let high: Double
    let value: Double
    var mark: Double?
    let format: (Double) -> String

    var body: some View {
        let spread = max(high - low, .ulpOfOne)
        let position = min(max((value - low) / spread, 0), 1)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(title).font(.caption).foregroundStyle(.secondary)
                Spacer()
                if let mark { Text("Avg \(format(mark))").font(.caption.weight(.semibold)).monospacedDigit() }
            }
            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Capsule().fill(.quaternary).frame(height: 4)
                    if let mark {
                        Capsule().fill(.secondary).frame(width: 2, height: 12)
                            .offset(x: min(max((mark - low) / spread, 0), 1) * (geometry.size.width - 2))
                    }
                    Circle().fill(Color.wireAccent).frame(width: 12, height: 12)
                        .overlay(Circle().stroke(.background, lineWidth: 2))
                        .offset(x: position * (geometry.size.width - 12))
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 14)
            HStack {
                Text(format(low))
                Spacer()
                Text(format(high))
            }
            .font(.caption.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title) from \(format(low)) to \(format(high)), currently \(format(value))")
    }
}

private struct RecommendationBar: View {
    let trend: YValue
    private let kinds: [(key: String, title: String, color: Color)] = [
        ("strongBuy", "Strong buy", .green), ("buy", "Buy", .mint), ("hold", "Hold", .gray), ("sell", "Sell", .orange), ("strongSell", "Strong sell", .red),
    ]

    var body: some View {
        let counts = kinds.map { Int(trend[$0.key]?.raw ?? 0) }
        let total = max(counts.reduce(0, +), 1)
        VStack(alignment: .leading, spacing: 8) {
            GeometryReader { geometry in
                HStack(spacing: 2) {
                    ForEach(kinds.indices.filter { counts[$0] > 0 }, id: \.self) { index in
                        kinds[index].color.frame(width: max(geometry.size.width * Double(counts[index]) / Double(total) - 2, 2))
                    }
                }
                .clipShape(.capsule)
            }
            .frame(height: 10)
            FlowLayout(spacing: 10) {
                ForEach(kinds.indices.filter { counts[$0] > 0 }, id: \.self) { index in
                    HStack(spacing: 4) {
                        Circle().fill(kinds[index].color).frame(width: 7, height: 7)
                        Text("\(counts[index]) \(kinds[index].title)")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct EarningsQuarter: Identifiable {
    struct Upcoming {
        let date: Date
        let estimated: Bool
        let range: String?
        let revenue: String?
    }

    let id: String
    let actual: Double?
    let estimate: Double?
    let surprise: String?
    let fiscalQuarter: String?
    let reported: Date?
    let revenue: Double?
    let earnings: Double?
    var upcoming: Upcoming?

    init(id: String, actual: Double?, estimate: Double?, surprise: String?, fiscalQuarter: String?, reported: Date?, revenue: Double?, earnings: Double?, upcoming: Upcoming? = nil) {
        self.id = id; self.actual = actual; self.estimate = estimate; self.surprise = surprise
        self.fiscalQuarter = fiscalQuarter; self.reported = reported; self.revenue = revenue; self.earnings = earnings
        self.upcoming = upcoming
    }

    init?(_ value: YValue, financials: YValue?) {
        guard let label = value["date"]?.text, let actual = value["actual"]?.raw else { return nil }
        id = label
        self.actual = actual
        estimate = value["estimate"]?.raw
        surprise = value["surprisePct"]?.text
        fiscalQuarter = value["fiscalQuarter"]?.text
        reported = value["reportedDate"]?.date
        revenue = financials?["revenue"]?.raw
        earnings = financials?["earnings"]?.raw
    }
}

private struct FiscalYear: Identifiable {
    let id: String
    let revenue: Double
    let earnings: Double

    init?(_ value: YValue) {
        guard let year = value["date"]?.raw, let revenue = value["revenue"]?.raw, let earnings = value["earnings"]?.raw else { return nil }
        id = String(Int(year))
        self.revenue = revenue
        self.earnings = earnings
    }
}

private struct EarningsChart: View {
    let quarters: [EarningsQuarter]
    let currency: String
    @State private var selected: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("EPS actual vs estimate").font(.caption).foregroundStyle(.secondary)
            Chart {
                ForEach(quarters) { quarter in
                    let dim = selected != nil && selected != quarter.id
                    if let estimate = quarter.estimate {
                        PointMark(x: .value("Quarter", quarter.id), y: .value("EPS", estimate))
                            .symbol(.circle)
                            .symbolSize(110)
                            .foregroundStyle(.gray.opacity(dim ? 0.15 : 0.35))
                    }
                    if let actual = quarter.actual {
                        PointMark(x: .value("Quarter", quarter.id), y: .value("EPS", actual))
                            .symbolSize(110)
                            .foregroundStyle(actual >= (quarter.estimate ?? actual) ? Color.green : Color.red)
                            .opacity(dim ? 0.3 : 1)
                            .annotation(position: .top, spacing: 4) {
                                if let surprise = quarter.surprise, let value = Double(surprise) {
                                    Text((value >= 0 ? "+" : "") + surprise + "%").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                                }
                            }
                    }
                }
            }
            .chartYAxis { AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) }
            .chartOverlay { proxy in
                CategoryScrub(proxy: proxy, ids: quarters.map(\.id), selection: $selected) { id in
                    if let quarter = quarters.first(where: { $0.id == id }) { readout(quarter) }
                }
            }
            .frame(height: 140)
            HStack(spacing: 12) {
                Label { Text("Actual") } icon: { Circle().fill(.green).frame(width: 7, height: 7) }
                Label { Text("Estimate") } icon: { Circle().fill(.gray.opacity(0.35)).frame(width: 7, height: 7) }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func readout(_ quarter: EarningsQuarter) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(quarter.fiscalQuarter.map { "FY " + $0 } ?? quarter.id).fontWeight(.semibold)
                if let reported = quarter.reported {
                    Text("Reported " + reported.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: TimeZone(identifier: "UTC")!)))
                        .foregroundStyle(.secondary)
                }
            }
            if let upcoming = quarter.upcoming {
                ReadoutRow(label: "Reports", value: upcoming.date.formatted(date: .abbreviated, time: .omitted) + (upcoming.estimated ? " (est.)" : ""))
                if let estimate = quarter.estimate { ReadoutRow(label: "EPS estimate", value: eps(estimate)) }
                if let range = upcoming.range { ReadoutRow(label: "EPS range", value: range) }
                if let revenue = upcoming.revenue { ReadoutRow(label: "Revenue estimate", value: revenue) }
            }
            if let actual = quarter.actual { ReadoutRow(label: "EPS actual", value: eps(actual)) }
            if let actual = quarter.actual, let estimate = quarter.estimate {
                ReadoutRow(label: "EPS estimate", value: eps(estimate))
                let difference = actual - estimate
                ReadoutRow(label: difference >= 0 ? "Beat" : "Missed",
                           value: eps(abs(difference)) + (quarter.surprise.map { " (\($0)%)" } ?? ""),
                           tint: difference >= 0 ? .green : .red)
            }
            if let revenue = quarter.revenue {
                ReadoutRow(label: "Revenue", value: compact(revenue, currency: currency))
            }
            if let earnings = quarter.earnings {
                ReadoutRow(label: "Net income", value: compact(earnings, currency: currency))
                if let revenue = quarter.revenue, revenue != 0 {
                    ReadoutRow(label: "Margin", value: (earnings / revenue).formatted(.percent.precision(.fractionLength(1))))
                }
            }
        }
    }

    private func eps(_ value: Double) -> String {
        value.formatted(.currency(code: currency).precision(.fractionLength(2)))
    }
}

private struct AnnualChart: View {
    let years: [FiscalYear]
    let currency: String
    @State private var selected: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Annual revenue & earnings").font(.caption).foregroundStyle(.secondary)
            Chart {
                ForEach(years) { year in
                    let opacity = selected == nil || selected == year.id ? 1.0 : 0.3
                    BarMark(x: .value("Year", year.id), y: .value("Amount", year.revenue))
                        .foregroundStyle(by: .value("Metric", "Revenue"))
                        .position(by: .value("Metric", "Revenue"))
                        .opacity(opacity)
                    BarMark(x: .value("Year", year.id), y: .value("Amount", year.earnings))
                        .foregroundStyle(by: .value("Metric", "Earnings"))
                        .position(by: .value("Metric", "Earnings"))
                        .opacity(opacity)
                }
            }
            .chartForegroundStyleScale(["Revenue": Color.wireAccent, "Earnings": Color.green])
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { value in
                    AxisGridLine()
                    AxisValueLabel { if let amount = value.as(Double.self) { Text(amount.formatted(.number.notation(.compactName))) } }
                }
            }
            .chartLegend(position: .bottom, alignment: .leading)
            .chartOverlay { proxy in
                CategoryScrub(proxy: proxy, ids: years.map(\.id), selection: $selected) { id in
                    if let year = years.first(where: { $0.id == id }) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("FY " + year.id).fontWeight(.semibold)
                            ReadoutRow(label: "Revenue", value: compact(year.revenue, currency: currency), tint: .wireAccent)
                            ReadoutRow(label: "Earnings", value: compact(year.earnings, currency: currency), tint: .green)
                            if year.revenue != 0 {
                                ReadoutRow(label: "Margin", value: (year.earnings / year.revenue).formatted(.percent.precision(.fractionLength(1))))
                            }
                        }
                    }
                }
            }
            .frame(height: 170)
        }
    }
}

private func compact(_ value: Double, currency: String) -> String {
    value.formatted(.currency(code: currency).notation(.compactName).precision(.fractionLength(2)))
}

private struct ReadoutRow: View {
    let label: String
    let value: String
    var tint: Color?

    var body: some View {
        HStack(spacing: 12) {
            Text(label).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(value).fontWeight(.semibold).foregroundStyle(tint ?? .primary)
        }
    }
}

private struct CategoryScrub<Readout: View>: View {
    let proxy: ChartProxy
    let ids: [String]
    @Binding var selection: String?
    @ViewBuilder let readout: (String) -> Readout
    @State private var size = CGSize.zero

    var body: some View {
        GeometryReader { geometry in
            let plot = proxy.plotFrame.map { geometry[$0] } ?? geometry.frame(in: .local)
            ZStack(alignment: .topLeading) {
                Color.clear.contentShape(.rect)
                if let selection, let x = proxy.position(forX: selection) {
                    Rectangle()
                        .fill(.secondary.opacity(0.5))
                        .frame(width: 1, height: plot.height)
                        .position(x: plot.minX + x, y: plot.midY)
                    readout(selection)
                        .font(.caption)
                        .monospacedDigit()
                        .frame(minWidth: 170)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .glassEffect(.regular, in: .rect(cornerRadius: 14))
                        .fixedSize()
                        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
                        .position(
                            x: min(max(plot.minX + x, size.width / 2), geometry.size.width - size.width / 2),
                            y: plot.minY - size.height / 2 - 6
                        )
                        .allowsHitTesting(false)
                }
            }
            .gesture(ScrubGesture { location in update(location?.x, plot: plot) })
        }
        .sensoryFeedback(.selection, trigger: selection) { _, new in new != nil }
    }

    private func update(_ location: CGFloat?, plot: CGRect) {
        guard let location, !ids.isEmpty else {
            selection = nil
            return
        }
        let x = min(max(location - plot.minX, 0), plot.width)
        let nearest = ids.min { lhs, rhs in
            abs((proxy.position(forX: lhs) ?? .infinity) - x) < abs((proxy.position(forX: rhs) ?? .infinity) - x)
        }
        if selection != nearest { selection = nearest }
    }
}

extension MarketChart {
    func money(_ value: Double) -> String {
        value.formatted(.currency(code: currency).precision(.fractionLength(decimals)))
    }

    func reference(for range: ChartRange) -> Double? {
        guard range == .day else { return points.first?.close }
        return awaitingOpen ? price : previousClose ?? points.first?.close
    }
}

/// Several events can share one bar in longer ranges. One tap reveals all of them.
private struct CatalystCard: View {
    let events: [ChartCatalyst]
    let zone: TimeZone
    let open: (Story) -> Void
    let close: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(events) { event in
                    if let story = event.story {
                        Button { open(story) } label: {
                            HStack {
                                details(event)
                                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Opens the story")
                    } else {
                        details(event)
                    }
                }
            }
            .padding(.vertical, 14)
            Button(action: close) {
                Image(systemName: "xmark").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
        }
        .padding(.leading, 14)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
    }

    private func details(_ event: ChartCatalyst) -> some View {
        let date = event.date.formatted(event.dateOnly ? Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: .gmt) : Date.FormatStyle(date: .abbreviated, time: .shortened, timeZone: zone))
        let severity = event.story.map { $0.priority.capitalized + " · " } ?? ""
        return VStack(alignment: .leading, spacing: 4) {
            Label(event.title, systemImage: event.kind.icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(event.kind == .earnings ? Color.orange : Color.primary)
            if let detail = event.detail { Text(detail).font(.caption) }
            Text(severity + event.source + " · " + date).font(.caption2).foregroundStyle(.secondary)
        }
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ScrubScrollLock: ViewModifier {
    let scrub: Scrub

    func body(content: Content) -> some View {
        content.scrollDisabled(scrub.active)
    }
}

private struct QuoteHeader: View {
    let chart: MarketChart
    let live: MarketChart?
    let range: ChartRange
    let scrub: Scrub

    var body: some View {
        let point = scrub.index.flatMap { chart.points.indices.contains($0) ? chart.points[$0] : nil }
        let current = live?.price ?? chart.price
        let extended = point == nil ? live?.extendedQuote : nil
        let price = point?.close ?? extended?.price ?? current
        let prior = point == nil && range == .day && chart.awaitingOpen
        let reference = prior ? chart.previousClose : chart.reference(for: range)
        VStack(alignment: .leading, spacing: 4) {
            Text(chart.money(price))
                .font(.largeTitle.weight(.bold))
                .monospacedDigit()
                .numericTextTransition(value: price, animated: point == nil)
            if let reference {
                let value = point?.close ?? current
                change(value - reference, reference, label: point.map { stamp($0.date) } ?? (prior ? "Prior close" : range.caption))
            }
            if let extended {
                change(extended.price - current, current, label: extended.label)
            }
            Text(point == nil ? (live ?? chart).status : (point!.extended ? "Extended hours" : "Regular session"))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func change(_ delta: Double, _ base: Double, label: String) -> some View {
        let percent = base == 0 ? 0 : delta / base
        return HStack(spacing: 6) {
            Text((delta >= 0 ? "+" : "") + delta.formatted(.number.precision(.fractionLength(chart.decimals))))
                .numericTextTransition(value: delta, animated: scrub.index == nil)
            Text("(" + percent.formatted(.percent.precision(.fractionLength(2)).sign(strategy: .always())) + ")")
                .numericTextTransition(value: percent, animated: scrub.index == nil)
            Text(label).foregroundStyle(.secondary)
        }
        .font(.subheadline.weight(.semibold))
        .monospacedDigit()
        .foregroundStyle(delta >= 0 ? Color.green : Color.red)
        .lineLimit(1)
    }

    private func stamp(_ date: Date) -> String {
        date.formatted(range.stampStyle(chart.timeZone))
    }
}

private extension ChartRange {
    /// Axis labels at natural boundaries (hour, day, week, month, year) in the exchange's time zone, keyed by point id.
    /// Labels come only from observed points, so a session still in progress never gets a label for time that has not happened.
    func ticks(for points: [PricePoint], zone: TimeZone, domain: Int) -> [Int: String] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let unit: Calendar.Component
        let style: Date.FormatStyle
        switch self {
        case .day: (unit, style) = (.hour, Date.FormatStyle(timeZone: zone).hour())
        case .week: (unit, style) = (.day, Date.FormatStyle(timeZone: zone).weekday(.abbreviated))
        case .month: (unit, style) = (.weekOfYear, Date.FormatStyle(timeZone: zone).month(.abbreviated).day())
        case .threeMonths, .sixMonths, .ytd, .year: (unit, style) = (.month, Date.FormatStyle(timeZone: zone).month(.abbreviated))
        case .fiveYears, .max: (unit, style) = (.year, Date.FormatStyle(timeZone: zone).year())
        }
        var starts: [PricePoint] = []
        var previous: Date?
        for point in points {
            let start = calendar.dateInterval(of: unit, for: point.date)?.start
            if start != previous { starts.append(point) }
            previous = start
        }
        // The leading bucket is usually partial and its label would sit on the plot's edge.
        let kept = starts.filter { Double($0.id) >= Double(domain) * 0.04 }
        let spacing = Swift.max(1, domain / 6)
        var lastID = -spacing
        let spaced = kept.filter { point in
            guard point.id - lastID >= spacing else { return false }
            lastID = point.id
            return true
        }
        return Dictionary(uniqueKeysWithValues: spaced.map { ($0.id, $0.date.formatted(style)) })
    }

    func stampStyle(_ zone: TimeZone) -> Date.FormatStyle {
        switch self {
        case .day: Date.FormatStyle(date: .omitted, time: .shortened, timeZone: zone)
        case .week, .month: Date.FormatStyle(date: .abbreviated, time: .shortened, timeZone: zone)
        default: Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: zone)
        }
    }
}

private struct PriceChart: View {
    let chart: MarketChart
    let range: ChartRange
    let live: Bool
    let scrub: Scrub
    let markers: [ChartCatalyst.Marker]
    let picked: ChartCatalyst.Marker.ID?
    let pick: (ChartCatalyst.Marker.ID) -> Void

    var body: some View {
        let points = chart.points
        let reference = chart.reference(for: range)
        let overnight = range == .day ? chart.currentOvernightTrade() : nil
        let overnightX = overnight.flatMap { trade in
            points.last.map { $0.id + max(1, Int(ceil(trade.date.timeIntervalSince($0.date) / 120))) }
        }
        let up = (overnight?.price ?? points.last?.close ?? 0) >= (reference ?? points.first?.close ?? 0)
        let tint = up ? Color.green : Color.red
        let closes = points.map(\.close) + (range == .day ? [reference, overnight?.price].compactMap { $0 } : [])
        let low = closes.min() ?? 0, high = closes.max() ?? 1
        let pad = max((high - low) * 0.08, high * 0.0005)
        let floor = low - pad
        let split = points.contains(where: \.extended)
        let domain = max(chart.slots, points.count, (overnightX ?? -1) + 2)
        let ticks = range.ticks(for: points, zone: chart.timeZone, domain: domain)
        let digits = high >= 1000 ? 0 : chart.decimals
        Chart {
            ForEach(points) { point in
                AreaMark(x: .value("Time", point.id), yStart: .value("Floor", floor), yEnd: .value("Price", point.close))
                    .interpolationMethod(.monotone)
                    .foregroundStyle(LinearGradient(colors: [tint.opacity(0.22), tint.opacity(0)], startPoint: .top, endPoint: .bottom))
            }
            ForEach(points) { point in
                LineMark(x: .value("Time", point.id), y: .value("Price", point.close), series: .value("Session", "all"))
                    .interpolationMethod(.monotone)
                    .foregroundStyle(tint.opacity(split ? 0.4 : 1))
                    .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            }
            if split {
                ForEach(points.filter { !$0.extended }) { point in
                    LineMark(x: .value("Time", point.id), y: .value("Price", point.close), series: .value("Session", "regular\(point.run)"))
                        .interpolationMethod(.monotone)
                        .foregroundStyle(tint)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                }
            }
            // Earnings, dividends and splits keep a lettered badge.
            ForEach(markers) { marker in
                let news = marker.event.kind == .news
                let selected = marker.id == picked
                PointMark(x: .value("Event", marker.index), y: .value("Price", points[marker.index].close))
                    .symbolSize(selected ? 90 : news ? 40 : 44)
                    .foregroundStyle(marker.event.kind == .earnings ? Color.orange : news ? Color.primary : Color.secondary)
                    .opacity(news && !selected ? 0.75 : 1)
                    .annotation(position: .bottom, spacing: 4) {
                        if !news {
                            Text(marker.event.kind.badge)
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(marker.event.kind == .earnings ? Color.orange : Color.secondary)
                        }
                    }
            }
            if let overnight, let overnightX {
                // The overnight price trades apart from the day's bars, so draw the gap from the last bar to it instead of leaving it floating.
                if let last = points.last {
                    LineMark(x: .value("Time", last.id), y: .value("Price", last.close), series: .value("Session", "overnight"))
                        .interpolationMethod(.linear)
                        .foregroundStyle(tint.opacity(0.6))
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, dash: [4, 4]))
                    LineMark(x: .value("Time", overnightX), y: .value("Price", overnight.price), series: .value("Session", "overnight"))
                        .interpolationMethod(.linear)
                        .foregroundStyle(tint.opacity(0.6))
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, dash: [4, 4]))
                }
                PointMark(x: .value("Time", overnightX), y: .value("Overnight price", overnight.price))
                    .symbolSize(55)
                    .foregroundStyle(tint)
                    .annotation(position: .top, alignment: .trailing, spacing: 5) {
                        Text("Overnight · " + overnight.date.formatted(range.stampStyle(chart.timeZone)))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
            }
            if range == .day, let reference {
                RuleMark(y: .value("Previous close", reference))
                    .foregroundStyle(.secondary.opacity(0.5))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [2, 4]))
                    .annotation(position: .top, alignment: .leading, spacing: 2) {
                        Text("Prev close")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
            }
        }
        .chartXScale(domain: 0...(domain - 1))
        .chartYScale(domain: floor...(high + pad))
        .chartXAxis {
            AxisMarks(values: ticks.keys.sorted()) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5)).foregroundStyle(.quaternary)
                AxisValueLabel {
                    if let id = value.as(Int.self), let text = ticks[id] {
                        Text(text).font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .trailing, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5)).foregroundStyle(.quaternary)
                AxisValueLabel {
                    if let price = value.as(Double.self) {
                        Text(price.formatted(.number.precision(.fractionLength(digits))))
                            .font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
            }
        }
        .chartLegend(.hidden)
        .chartOverlay { proxy in
            ScrubOverlay(proxy: proxy, chart: chart, range: range, tint: tint, scrub: scrub,
                         liveDot: live && overnight == nil, markers: markers, pick: pick)
        }
        .accessibilityActions {
            ForEach(markers) { marker in
                Button(marker.event.title) { pick(marker.id) }
            }
        }
        .accessibilityLabel("\(chart.symbol) price chart, \(range.caption)")
        .accessibilityValue(overnight.map { "Overnight \(chart.money($0.price)), \($0.date.formatted(range.stampStyle(chart.timeZone)))" } ?? "")
        .accessibilityIdentifier("stock-price-chart")
    }
}

private struct ScrubGesture: UIGestureRecognizerRepresentable {
    let changed: (CGPoint?) -> Void

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        recognizer.minimumPressDuration = 0.18
        recognizer.allowableMovement = 12
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed: changed(context.converter.localLocation)
        default: changed(nil)
        }
    }
}

private struct ScrubOverlay: View {
    let proxy: ChartProxy
    let chart: MarketChart
    let range: ChartRange
    let tint: Color
    let scrub: Scrub
    /// The streaming price's dot at the latest bar, hidden while a point is held.
    let liveDot: Bool
    /// Plotted events; a tap near one picks it. Scrubbing ignores them.
    let markers: [ChartCatalyst.Marker]
    let pick: (ChartCatalyst.Marker.ID) -> Void

    var body: some View {
        GeometryReader { geometry in
            let plot = proxy.plotFrame.map { geometry[$0] } ?? geometry.frame(in: .local)
            ZStack(alignment: .topLeading) {
                Color.clear.contentShape(.rect)
                if let index = scrub.index, chart.points.indices.contains(index),
                   let x = proxy.position(forX: index), let y = proxy.position(forY: chart.points[index].close) {
                    let point = chart.points[index]
                    Rectangle()
                        .fill(.secondary.opacity(0.6))
                        .frame(width: 1, height: plot.height)
                        .position(x: plot.minX + x, y: plot.midY)
                    Circle()
                        .fill(tint)
                        .frame(width: 11, height: 11)
                        .overlay(Circle().stroke(.background, lineWidth: 2))
                        .position(x: plot.minX + x, y: plot.minY + y)
                    Text(chart.money(point.close) + "  " + point.date.formatted(range.stampStyle(chart.timeZone)))
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .glassEffect(.regular, in: .capsule)
                        .fixedSize()
                        .position(x: min(max(plot.minX + x, plot.minX + 80), plot.maxX - 80), y: plot.minY - 6)
                } else if liveDot, let last = chart.points.last,
                          let x = proxy.position(forX: last.id), let y = proxy.position(forY: last.close) {
                    // symbolSize 150 and 40 in the chart's own units: a soft halo around a solid dot.
                    Circle()
                        .fill(tint.opacity(0.25))
                        .frame(width: 14, height: 14)
                        .overlay(Circle().fill(tint).frame(width: 7, height: 7))
                        .position(x: plot.minX + x, y: plot.minY + y)
                        .allowsHitTesting(false)
                }
            }
            .gesture(ScrubGesture { location in update(location?.x, plot: plot) })
            .gesture(SpatialTapGesture().onEnded { tap in
                if let marker = nearestMarker(to: tap.location, plot: plot) { pick(marker.id) }
            })
        }
        .sensoryFeedback(.impact(weight: .light), trigger: scrub.active) { _, active in active }
    }

    /// The event dot within a fingertip of the tap, nearest first.
    private func nearestMarker(to location: CGPoint, plot: CGRect) -> ChartCatalyst.Marker? {
        markers.compactMap { marker -> (ChartCatalyst.Marker, CGFloat)? in
            guard chart.points.indices.contains(marker.index), let x = proxy.position(forX: marker.index),
                  let y = proxy.position(forY: chart.points[marker.index].close) else { return nil }
            let distance = hypot(plot.minX + x - location.x, plot.minY + y - location.y)
            return distance <= 24 ? (marker, distance) : nil
        }
        .min { $0.1 < $1.1 }?.0
    }

    private func update(_ location: CGFloat?, plot: CGRect) {
        #if DEBUG
        if location == nil, CommandLine.arguments.contains("-chartKeepSelection") { return }
        #endif
        guard let location, !chart.points.isEmpty else {
            scrub.set(nil)
            return
        }
        let raw = proxy.value(atX: location - plot.minX, as: Int.self) ?? 0
        scrub.set(min(max(raw, 0), chart.points.count - 1))
    }
}
