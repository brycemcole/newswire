import SwiftUI

struct WireSectionHeader: View {
    let title: String
    let detail: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            if let detail {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.top, 2)
    }
}

/// Dense, scannable Bloomberg-style wire row: monospaced rank or clock stamp on the left,
/// crisp catalyst headline and single compact ticker/source line on the right.
struct WireRow: View {
    let story: Story
    var rank: Int? = nil
    var showDay: Bool = false
    var isYoursOverride: Bool? = nil
    @Environment(\.feedStore) private var feedStore
    @State private var headlineText: String

    init(story: Story, rank: Int? = nil, showDay: Bool = false, isYours: Bool? = nil) {
        self.story = story
        self.rank = rank
        self.showDay = showDay
        self.isYoursOverride = isYours
        _headlineText = State(initialValue: WireHeadlineRewriter.shared.headline(for: story))
    }

    private var isSeen: Bool { ReadState.shared.contains(story) }
    private var unreadPriority: String { isSeen ? "normal" : story.priority }
    private var isYours: Bool { isYoursOverride ?? HomeSymbols.isYours(story) }

    private var railColor: Color {
        if unreadPriority == "breaking" { return .red }
        if unreadPriority == "urgent" || isYours { return Color.wireAccent }
        return .secondary
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            leftRail
            VStack(alignment: .leading, spacing: 2.5) {
                Text(headlineText)
                    .font(rank != nil ? .callout.weight(.semibold) : .subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                metaLine
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .opacity(isSeen ? 0.48 : 1)
        .animation(.easeOut(duration: 0.2), value: isSeen)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .contextMenu {
            Button {
                SavedStories.shared.toggle(story, articleText: Summarizer.shared.texts[story.url.absoluteString])
            } label: {
                let isSaved = SavedStories.shared.contains(story)
                Label(isSaved ? "Remove Saved Story" : "Save Story",
                      systemImage: isSaved ? "bookmark.slash" : "bookmark")
            }
            Button { feedStore?.apply(.source(story.source)) } label: { Label("More from \(story.source)", systemImage: "newspaper") }
            if story.isBrain {
                Button { feedStore?.apply(.agent("brain")) } label: { Label("Only Brain picks", systemImage: "brain") }
            }
            ShareLink(item: story.url)
        }
        .onAppear { syncHeadline() }
        .onChange(of: story.id) { _, _ in syncHeadline() }
        .onReceive(WireHeadlineRewriter.shared.updates(for: story)) {
            let next = WireHeadlineRewriter.shared.headline(for: story)
            if next != headlineText {
                withAnimation(.easeOut(duration: 0.16)) { headlineText = next }
            }
        }
    }

    private func syncHeadline() {
        let next = WireHeadlineRewriter.shared.headline(for: story)
        if next != headlineText { headlineText = next }
    }

    private var leftRail: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let rank {
                Text("\(rank)")
                    .font(.subheadline.monospacedDigit().weight(.bold))
                    .foregroundStyle(railColor)
                Text(story.publishedAt.wireAge)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            } else {
                Text(WireHeadline.clockTime(story.publishedAt))
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(railColor)
                    .lineLimit(1)
                if showDay && !Calendar.current.isDateInToday(story.publishedAt) {
                    Text(WireHeadline.shortDay(story.publishedAt))
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
        }
        .frame(width: 38, alignment: .leading)
    }

    private var metaLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            if unreadPriority == "breaking" {
                Text("Breaking")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.red)
                    .fixedSize()
                Text("·").font(.caption).foregroundStyle(.tertiary)
            } else if unreadPriority == "urgent" && rank == nil {
                Text("Urgent")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.wireAccent)
                    .fixedSize()
                Text("·").font(.caption).foregroundStyle(.tertiary)
            }
            if isYours {
                Image(systemName: "star.fill")
                    .font(.caption2)
                    .foregroundStyle(Color.wireAccent)
                    .accessibilityLabel("Your symbol")
            }
            if story.isBrain {
                Image(systemName: "brain")
                    .font(.caption2)
                    .foregroundStyle(Color.wireAccent)
                    .accessibilityLabel("Brain pick")
            }
            WireTickerTape(story: story)
            Text(WireHeadline.shortSource(story.source))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }
}

/// Flat inline ticker + % move strip for dense wire rows (no capsules or extra line height).
struct WireTickerTape: View {
    let story: Story
    @State private var symbols: [String]
    @State private var quotes: [String: Quote]

    init(story: Story) {
        self.story = story
        let store = QuoteStore.shared
        let found = store.peekSymbols(for: story, limit: 2)
        _symbols = State(initialValue: found)
        _quotes = State(initialValue: store.peekQuotes(found))
    }

    var body: some View {
        Group {
            if !symbols.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    ForEach(symbols, id: \.self) { symbol in
                        HStack(alignment: .firstTextBaseline, spacing: 3) {
                            Text(symbol)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(.primary)
                            if let quote = quotes[symbol] {
                                let pct = quote.extended?.changePercent ?? quote.changePercent
                                Text(HomeFormat.percent(pct))
                                    .font(.caption.monospacedDigit().weight(.medium))
                                    .foregroundStyle(QuoteFormat.color(pct))
                            }
                        }
                        .fixedSize()
                    }
                    Text("·").font(.caption).foregroundStyle(.tertiary)
                }
                .layoutPriority(1)
            }
        }
        .onAppear { syncQuotes() }
        .onChange(of: story.id) { _, _ in syncQuotes() }
        .onReceive(QuoteStore.shared.updates) { keys in
            let store = QuoteStore.shared
            guard keys.contains("#" + story.id) || !keys.isDisjoint(with: store.candidates(for: story)) else { return }
            syncQuotes()
        }
        .task(id: story.id) {
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            QuoteStore.shared.want(QuoteStore.shared.candidates(for: story))
        }
    }

    private func syncQuotes() {
        let store = QuoteStore.shared
        let next = store.peekSymbols(for: story, limit: 2)
        let nextQuotes = store.peekQuotes(next)
        if next != symbols { symbols = next }
        if nextQuotes != quotes { quotes = nextQuotes }
    }
}

#if DEBUG
struct WireFeedPreview: View {
    @State private var skyScroll = SkyScroll()
    @State private var ready = false

    private static let now = Date.now

    private static func sample(_ id: String, title: String, wire: String, source: String, minutesAgo: Double, priority: String = "normal", category: String = "markets", tickers: [String] = [], tags: [String] = ["headlines"]) -> (Story, String) {
        let published = now.addingTimeInterval(-minutesAgo * 60)
        let story = Story(
            id: id,
            externalId: id,
            title: title,
            summary: title,
            body: "Synthetic preview story for Bloomberg-style wire layout verification.",
            source: source,
            url: URL(string: "https://example.com/\(id)")!,
            publishedAt: published,
            receivedAt: published,
            category: category,
            priority: priority,
            tickers: tickers,
            tags: tags,
            agent: "preview",
            imageUrl: nil
        )
        return (story, wire)
    }

    private static let samples: [(Story, String)] = [
        sample("p1",
               title: "Super Micro Computer (SMCI) Shares Tumble After Report Says Employee Is Under Federal Investigation Over Alleged AI Chip Smuggling to China - Bloomberg",
               wire: "SMCI employee investigated for chip smuggling",
               source: "Bloomberg", minutesAgo: 11, priority: "breaking", tickers: ["SMCI", "NVDA"], tags: ["headlines", "material-company-event"]),
        sample("p2",
               title: "Federal Reserve Holds Benchmark Interest Rate Steady at 4.25%–4.50% and Projects Two Cuts in 2026 - Reuters",
               wire: "Fed holds rates at 4.25%; signals two 2026 cuts",
               source: "Reuters", minutesAgo: 38, priority: "breaking", category: "economy", tickers: ["SPY"], tags: ["headlines", "systemic-event"]),
        sample("p3",
               title: "Nvidia Warns of $5.5 Billion Quarterly Charge as US Tightens H20 AI Chip Export Curbs to China",
               wire: "NVDA takes $5.5B charge on tightened China H20 curbs",
               source: "Wall Street Journal", minutesAgo: 64, priority: "urgent", tickers: ["NVDA", "AMD"], tags: ["headlines", "material-company-event"]),
        sample("p4",
               title: "Here's Why Boeing Stock Is Falling Today — FAA Halts 737 MAX Production Expansion Over Wiring Inspection",
               wire: "BA: FAA halts 737 MAX output ramp over wiring check",
               source: "CNBC", minutesAgo: 92, priority: "urgent", tickers: ["BA"], tags: ["headlines", "material-company-event"]),
        sample("p5",
               title: "Crude Oil Jumps 4% After Tanker Traffic Pauses in Strait of Hormuz Amid Naval Escalation",
               wire: "Crude jumps 4% as Hormuz tanker traffic pauses",
               source: "Financial Times", minutesAgo: 125, priority: "urgent", tickers: ["USO", "XOM"], tags: ["headlines", "systemic-event"]),
        sample("p6",
               title: "Apple (NASDAQ: AAPL) Suppliers Ramp India iPhone Output 25% Ahead of Tariff Review",
               wire: "AAPL suppliers boost India iPhone output 25% ahead of tariffs",
               source: "Bloomberg", minutesAgo: 6, tickers: ["AAPL"]),
        sample("p7",
               title: "Microsoft Cloud Revenue Beats Consensus on Azure AI Capacity Additions - Reuters",
               wire: "MSFT cloud beats on Azure AI capacity expansion",
               source: "Reuters", minutesAgo: 19, tickers: ["MSFT"]),
        sample("p8",
               title: "US 10-Year Treasury Auction Draws Weak Foreign Demand; Tail Widens 2.4 bps",
               wire: "10Y Treasury auction tails 2.4 bps on weak foreign demand",
               source: "MarketWatch", minutesAgo: 31, category: "economy", tickers: ["TLT"]),
        sample("p9",
               title: "Eli Lilly Cuts Cash Price of Zepbound Vials by 15% to Expand Direct Sales",
               wire: "LLY cuts direct Zepbound vial prices 15%",
               source: "Reuters", minutesAgo: 52, tickers: ["LLY"]),
        sample("p10",
               title: "Tesla Cuts Model Y Lease Rates in Europe as Q4 Deliveries Trail Estimates",
               wire: "TSLA cuts Europe Model Y leases as Q4 deliveries lag",
               source: "Bloomberg", minutesAgo: 78, tickers: ["TSLA"]),
        sample("p11",
               title: "JPMorgan Raises S&P 500 Year-End Target to 6,400 on Margin Resilience",
               wire: "JPM lifts S&P 500 year-end target to 6,400",
               source: "Yahoo Finance", minutesAgo: 112, tickers: ["JPM", "SPY"]),
        sample("p12",
               title: "Core PPI Comes in Cooler Than Expected at +0.1% MoM vs +0.3% Est.",
               wire: "Core PPI cools to +0.1% MoM vs +0.3% expected",
               source: "CNBC", minutesAgo: 155, category: "economy"),
        sample("p13",
               title: "TSMC November Sales Jump 34% YoY on Nvidia Blackwell Wafer Demand",
               wire: "TSM Nov sales jump 34% YoY on Blackwell demand",
               source: "Financial Times", minutesAgo: 1620, tickers: ["TSM", "NVDA"]),
        sample("p14",
               title: "OPEC+ Delays Planned January Output Hike by Three Months",
               wire: "OPEC+ delays Jan output hike by three months",
               source: "Reuters", minutesAgo: 1710, tickers: ["USO"]),
    ]

    init() {
        Self.seedPreviewData()
    }

    private static func seedPreviewData() {
        WireHeadlineRewriter.shared.seedPreview(Self.samples)
        #if targetEnvironment(simulator)
        let quotes: [(String, Double, Double)] = [
            ("SMCI", 34.12, -9.4), ("NVDA", 132.40, -2.1), ("SPY", 602.85, 0.4),
            ("AMD", 128.10, -1.6), ("BA", 168.50, -3.8), ("USO", 76.20, 4.1),
            ("XOM", 118.40, 2.3), ("AAPL", 248.90, 1.1), ("MSFT", 449.20, 2.8),
            ("TLT", 90.15, -0.9), ("LLY", 812.00, 1.4), ("TSLA", 388.20, -2.5),
            ("JPM", 244.60, 0.7), ("TSM", 204.30, 3.2),
        ]
        QuoteStore.shared.seedPreview(quotes.map { symbol, price, pct in
            let prev = price / (1 + pct / 100)
            return Quote(symbol: symbol, name: symbol, match: nil, currency: "USD", exchange: "NMS", state: "regular",
                         price: price, change: price - prev, changePercent: pct, previousClose: prev, time: Self.now,
                         extended: nil, points: [], extendedPoints: [], url: URL(string: "https://example.com/\(symbol)")!)
        })
        #endif
    }

    private var stories: [Story] { Self.samples.map(\.0) }

    var body: some View {
        let partition = StoryRanking.partition(stories, topLimit: 5, now: Self.now)
        NavigationStack {
            List {
                MarketStatusLine(now: Self.now, onQuote: { _ in })
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 5, trailing: 16))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                WireSectionHeader(title: "Top Today", detail: nil)
                    .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 3, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                ForEach(Array(partition.top.enumerated()), id: \.element.id) { index, story in
                    WireRow(story: story, rank: index + 1)
                        .listRowInsets(EdgeInsets(top: 7, leading: 16, bottom: 7, trailing: 16))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.visible)
                        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                }
                ForEach(Array(partition.days.enumerated()), id: \.element.id) { dayIndex, day in
                    WireSectionHeader(
                        title: dayIndex == 0 ? (day.isToday ? "Wire" : "Wire · \(day.label)") : day.label,
                        detail: dayIndex == 0 ? "Newest first" : nil
                    )
                    .listRowInsets(EdgeInsets(top: dayIndex == 0 ? 12 : 10, leading: 16, bottom: 3, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    ForEach(day.stories) { story in
                        WireRow(story: story)
                            .listRowInsets(EdgeInsets(top: 6.5, leading: 16, bottom: 6.5, trailing: 16))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.visible)
                            .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSpacing(0)
            .listSectionSeparator(.hidden)
            .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
            .scrollContentBackground(.hidden)
            .background { TwilightSky(scroll: skyScroll) }
            .navigationTitle(Self.now.formatted(.dateTime.month(.abbreviated).day()))
            .navigationSubtitle("\(Self.now.formatted(.dateTime.weekday(.wide))) · \(MarketStatusLine.status(at: Self.now))")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Image(systemName: "waveform.path.ecg").frame(width: 32, height: 32)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Image(systemName: "ellipsis").frame(width: 32, height: 32)
                }
            }
        }
    }
}
#endif
