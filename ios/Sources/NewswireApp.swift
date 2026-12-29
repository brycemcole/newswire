import SafariServices
import SwiftUI

@main struct NewswireApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var push
    @Environment(\.scenePhase) private var scenePhase

    #if DEBUG && targetEnvironment(simulator) || PERFMETER
    init() { FrameMeter.startIfRequested() }
    #endif

    var body: some Scene {
        WindowGroup {
            Group {
                #if DEBUG
                if CommandLine.arguments.contains("-shakeReportPreview") {
                    ShakeReportSheet(screen: UIImage(systemName: "newspaper") ?? UIImage()) {}
                } else if let index = CommandLine.arguments.firstIndex(of: "-quote"), CommandLine.arguments.indices.contains(index + 1) {
                    NavigationStack { QuoteDetail(symbol: CommandLine.arguments[index + 1]) }
                } else if CommandLine.arguments.contains("-articleMockups") {
                    ArticleMockupGallery()
                } else if CommandLine.arguments.contains("-goalsMockup") {
                    GoalsMockupGallery()
                } else if CommandLine.arguments.contains("-askResearchPreview") {
                    AskSheet()
                } else if CommandLine.arguments.contains("-sofiPreview") {
                    NavigationStack { SoFiConnectionView(preview: true) }
                        .scrollEdgeEffectStyle(.soft, for: .all)
                } else if CommandLine.arguments.contains("-sofi") {
                    NavigationStack { SoFiConnectionView() }
                        .scrollEdgeEffectStyle(.soft, for: .all)
                } else if CommandLine.arguments.contains("-financialFreshnessPreview") {
                    NavigationStack { FinancialFreshnessPreviewScreen() }
                } else if CommandLine.arguments.contains("-marketSessionPreview") {
                    MarketSessionPreview()
                } else if CommandLine.arguments.contains("-sessionAlertsPreview") {
                    SessionAlertsView(preview: true)
                } else if CommandLine.arguments.contains("-numericTransitionPreview") {
                    NumericTextPreview()
                } else if CommandLine.arguments.contains("-predictionHistoryPreview") {
                    PulseDetail()
                } else if CommandLine.arguments.contains("-priceWatch") {
                    NavigationStack { PriceWatchView() }
                } else if CommandLine.arguments.contains("-priceWatchPreview") {
                    NavigationStack { PriceWatchView(preview: true) }
                } else if MarketResearchFixture.launch != nil || CommandLine.arguments.contains("-openResearch") {
                    MarketResearchView()
                } else if CommandLine.arguments.contains("-quantPreviewBottom") {
                    QuantForecastView(preview: true, scrollToSection: "selfCorrection")
                } else if CommandLine.arguments.contains("-quantPreview") {
                    QuantForecastView(preview: true)
                } else if CommandLine.arguments.contains("-quant") {
                    QuantForecastView()
                } else if CommandLine.arguments.contains("-proactiveAgentPreview") {
                    NavigationStack { ProactiveAgentView() }
                } else if CommandLine.arguments.contains("-notificationSetupPreview") {
                    NavigationStack { PushSettingsView(preview: PushStatusPreview.fromArguments) }
                } else if CommandLine.arguments.contains("-wireFeedPreview") {
                    WireFeedPreview()
                } else if CommandLine.arguments.contains("-savedStoriesPreview") {
                    SavedStoriesPreview()
                } else if CommandLine.arguments.contains("-institutionalPreview") {
                    InstitutionalPreview()
                } else if CommandLine.arguments.contains("-tweetFeedPreview") {
                    TweetFeedPreview()
                } else if CommandLine.arguments.contains("-tweetPreview") {
                    TweetPreview()
                } else if CommandLine.arguments.contains("-storyLayoutPreview") {
                    StoryLayoutPreview()
                } else if let index = CommandLine.arguments.firstIndex(of: "-articlePreview"),
                   let raw = CommandLine.arguments.dropFirst(index + 1).first, let url = URL(string: raw) {
                    ArticleReaderPreview(url: url)
                } else if let index = CommandLine.arguments.firstIndex(of: "-dataPreview"), let route = CommandLine.arguments.dropFirst(index + 1).first {
                    DataReadingPreview(path: route)
                } else if CommandLine.arguments.contains("-ptrReportPreview"),
                          let source = URL(string: "https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035408.pdf") {
                    HousePTRDetailView(member: "April McClain Delaney", filed: "2026-09-09", filingID: "20035408", year: 2026, source: source)
                } else if CommandLine.arguments.contains("-statsPreview") {
                    MarketStatsPreview()
                } else if CommandLine.arguments.contains("-storyDesignPreview") {
                    StoryDesignPreview()
                } else if CommandLine.arguments.contains("-portfolioTickerPreview") {
                    PortfolioTickerPreview()
                } else if CommandLine.arguments.contains("-goalDetailPreview") {
                    GoalDetailPreview()
                } else if CommandLine.arguments.contains("-portfolioPreview") {
                    PortfolioPreview()
                } else if CommandLine.arguments.contains("-goalsPreview") {
                    GoalsPreview()
                } else if CommandLine.arguments.contains("-portfolioAudit") {
                    PortfolioView()
                } else if let index = CommandLine.arguments.firstIndex(of: "-widgetGallery") {
                    WidgetGallery(page: CommandLine.arguments.dropFirst(index + 1).first ?? "home")
                } else {
                    AppTabs()
                }
                #else
                AppTabs()
                #endif
            }
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                await PriceWatchStore.shared.refreshWhileActive()
            }
            .task(id: scenePhase) {
                guard scenePhase == .active else {
                    SoFiSession.shared.suspend()
                    return
                }
                await SoFiSession.shared.runWhileActive()
            }
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                await SoFiTrailStore.shared.runWhileActive()
            }
        }
        .backgroundTask(.appRefresh(FeedStore.refreshTaskID)) {
            await FeedStore.shared.backgroundRefresh()
        }
    }
}

extension Color {
    static var wireAccent: Color { Theme.shared.color }
}

struct PressSpringStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.94 : 1)
            .opacity(configuration.isPressed && reduceMotion ? 0.7 : 1)
            .animation(configuration.isPressed ? .easeOut(duration: 0.12) : .spring(duration: 0.32, bounce: 0.3), value: configuration.isPressed)
    }
}

extension EnvironmentValues {
    @Entry var feedStore: FeedStore?
}

nonisolated enum Accent: String, CaseIterable, Identifiable {
    case amber, yellow, lime, green, mint, cyan, blue, indigo, violet, purple, pink, rose, brown, graphite, white, phthalo, navy, olive

    var id: String { rawValue }

    var onColor: Color { self == .white ? Color(uiColor: .systemBackground) : .white }

    var color: Color {
        Color(uiColor: UIColor { traits in
            let dark = traits.userInterfaceStyle == .dark
            switch self {
            case .amber: return dark ? UIColor(red: 1.0, green: 0.69, blue: 0.30, alpha: 1) : UIColor(red: 0.52, green: 0.27, blue: 0.02, alpha: 1)
            case .yellow: return dark ? UIColor(red: 1.0, green: 0.84, blue: 0.35, alpha: 1) : UIColor(red: 0.58, green: 0.42, blue: 0.0, alpha: 1)
            case .lime: return dark ? UIColor(red: 0.72, green: 0.92, blue: 0.40, alpha: 1) : UIColor(red: 0.33, green: 0.50, blue: 0.0, alpha: 1)
            case .green: return dark ? UIColor(red: 0.55, green: 0.90, blue: 0.45, alpha: 1) : UIColor(red: 0.16, green: 0.50, blue: 0.10, alpha: 1)
            case .mint: return dark ? UIColor(red: 0.45, green: 0.92, blue: 0.85, alpha: 1) : UIColor(red: 0.0, green: 0.48, blue: 0.44, alpha: 1)
            case .cyan: return dark ? UIColor(red: 0.45, green: 0.85, blue: 1.0, alpha: 1) : UIColor(red: 0.0, green: 0.40, blue: 0.58, alpha: 1)
            case .blue: return dark ? UIColor(red: 0.50, green: 0.75, blue: 1.0, alpha: 1) : UIColor(red: 0.05, green: 0.36, blue: 0.75, alpha: 1)
            case .indigo: return dark ? UIColor(red: 0.66, green: 0.62, blue: 1.0, alpha: 1) : UIColor(red: 0.25, green: 0.20, blue: 0.72, alpha: 1)
            case .violet: return dark ? UIColor(red: 0.78, green: 0.65, blue: 1.0, alpha: 1) : UIColor(red: 0.42, green: 0.22, blue: 0.78, alpha: 1)
            case .purple: return dark ? UIColor(red: 0.88, green: 0.58, blue: 1.0, alpha: 1) : UIColor(red: 0.52, green: 0.10, blue: 0.66, alpha: 1)
            case .pink: return dark ? UIColor(red: 1.0, green: 0.62, blue: 0.82, alpha: 1) : UIColor(red: 0.75, green: 0.15, blue: 0.48, alpha: 1)
            case .rose: return dark ? UIColor(red: 1.0, green: 0.50, blue: 0.55, alpha: 1) : UIColor(red: 0.72, green: 0.10, blue: 0.20, alpha: 1)
            case .brown: return dark ? UIColor(red: 0.85, green: 0.68, blue: 0.50, alpha: 1) : UIColor(red: 0.45, green: 0.28, blue: 0.14, alpha: 1)
            case .graphite: return dark ? UIColor(red: 0.74, green: 0.77, blue: 0.80, alpha: 1) : UIColor(red: 0.34, green: 0.36, blue: 0.40, alpha: 1)
            case .white: return dark ? UIColor(white: 0.96, alpha: 1) : UIColor(white: 0.1, alpha: 1)
            case .phthalo: return dark ? UIColor(red: 0.32, green: 0.60, blue: 0.48, alpha: 1) : UIColor(red: 0.03, green: 0.30, blue: 0.22, alpha: 1)
            case .navy: return dark ? UIColor(red: 0.46, green: 0.54, blue: 0.82, alpha: 1) : UIColor(red: 0.07, green: 0.16, blue: 0.47, alpha: 1)
            case .olive: return dark ? UIColor(red: 0.66, green: 0.69, blue: 0.38, alpha: 1) : UIColor(red: 0.38, green: 0.40, blue: 0.08, alpha: 1)
            }
        })
    }
}

/// Read only inside `StorySuggestionsReader`, so a story clearing its symbols as it pops re-renders the dock, not the feed.
@Observable final class StorySuggestions {
    var symbols: [String] = []
}

struct StorySuggestionsReader<Content: View>: View {
    let source: StorySuggestions
    @ViewBuilder let content: ([String]) -> Content

    var body: some View { content(source.symbols) }
}

@Observable final class ReadState {
    static let shared = ReadState()
    /// Looked up by every row on every render, so it is a set; `order` keeps the oldest-first list that is trimmed and saved.
    private(set) var seen: Set<String>
    @ObservationIgnored private var order: [String]

    init() {
        order = UserDefaults.standard.stringArray(forKey: "seenStories") ?? []
        seen = Set(order)
    }

    func contains(_ story: Story) -> Bool { seen.contains(story.id) }

    func mark(_ story: Story) {
        guard !seen.contains(story.id) else { return }
        order.append(story.id)
        if order.count > 2000 { order.removeFirst(order.count - 2000) }
        seen = Set(order)
        UserDefaults.standard.set(order, forKey: "seenStories")
    }
}

@Observable final class SavedStories {
    static let shared = SavedStories()
    private(set) var items: [SavedStory]
    @ObservationIgnored private let defaults: UserDefaults
    private let key: String
    private let limit = 100
    private let articleLimit = 40_000

    init(defaults: UserDefaults = .standard, key: String = "savedStorySnapshots") {
        self.defaults = defaults
        self.key = key
        if let data = defaults.data(forKey: key), let saved = try? JSONDecoder().decode([SavedStory].self, from: data) {
            items = Array(saved.prefix(limit))
        } else {
            items = []
        }
    }

    func contains(_ story: Story) -> Bool { items.contains { $0.story.id == story.id } }

    func offlineText(for story: Story) -> String? {
        guard let text = items.first(where: { $0.story.id == story.id })?.articleText, !text.isEmpty else { return nil }
        return text
    }

    func search(_ query: String) -> [SavedStory] {
        guard !query.isEmpty else { return items }
        return items.filter { $0.matches(query) }
    }

    func toggle(_ story: Story, articleText: String?) {
        if let index = items.firstIndex(where: { $0.story.id == story.id }) {
            items.remove(at: index)
        } else {
            let snapshot = Story(id: story.id, externalId: story.externalId,
                                 title: String(Summarizer.shared.headline(for: story).prefix(500)), summary: String(story.summary.prefix(10_000)),
                                 body: String(story.body.prefix(20_000)), source: String(story.source.prefix(300)),
                                 url: story.url, publishedAt: story.publishedAt, receivedAt: story.receivedAt,
                                 category: story.category, priority: story.priority, tickers: story.tickers,
                                 tags: story.tags, agent: story.agent, imageUrl: nil, interaction: story.interaction)
            items.insert(SavedStory(story: snapshot, articleText: articleText.map { String($0.prefix(articleLimit)) }), at: 0)
            if items.count > limit { items.removeLast(items.count - limit) }
        }
        persist()
    }

    func remove(_ story: Story) {
        guard items.contains(where: { $0.story.id == story.id }) else { return }
        items.removeAll { $0.story.id == story.id }
        persist()
    }

    func updateOfflineText(_ text: String, for story: Story) {
        guard let index = items.firstIndex(where: { $0.story.id == story.id }) else { return }
        let capped = String(text.prefix(articleLimit))
        guard items[index].articleText != capped else { return }
        items[index] = SavedStory(story: items[index].story, articleText: capped)
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(items) { defaults.set(data, forKey: key) }
    }
}

struct SavedStory: Codable, Identifiable {
    var id: String { story.id }
    let story: Story
    let articleText: String?

    func matches(_ query: String) -> Bool {
        story.title.localizedCaseInsensitiveContains(query)
            || story.source.localizedCaseInsensitiveContains(query)
            || story.summary.localizedCaseInsensitiveContains(query)
            || story.body.localizedCaseInsensitiveContains(query)
            || (articleText?.localizedCaseInsensitiveContains(query) ?? false)
            || story.tickers.contains { $0.localizedCaseInsensitiveContains(query) }
            || story.tags.contains { $0.localizedCaseInsensitiveContains(query) }
    }
}

@Observable final class Theme {
    static let shared = Theme()
    var accent = Accent(rawValue: UserDefaults.standard.string(forKey: "accent") ?? "") ?? .amber {
        didSet { UserDefaults.standard.set(accent.rawValue, forKey: "accent") }
    }
    var custom: Color? = (UserDefaults.standard.array(forKey: "accentRGB") as? [Double]).flatMap { $0.count == 3 ? Color(red: $0[0], green: $0[1], blue: $0[2]) : nil } {
        didSet {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            if let custom, UIColor(custom).getRed(&r, green: &g, blue: &b, alpha: &a) {
                UserDefaults.standard.set([Double(r), Double(g), Double(b)], forKey: "accentRGB")
            } else {
                UserDefaults.standard.removeObject(forKey: "accentRGB")
            }
        }
    }
    var color: Color { custom ?? accent.color }
}

private enum FeedDestination: Hashable { case explore, quant }

private struct ConditionalWireSearch: ViewModifier {
    @Binding var presented: Bool
    @Binding var text: String
    @Binding var filters: [WireFilter]

    @ViewBuilder func body(content: Content) -> some View {
        if presented {
            content.searchable(text: $text, tokens: $filters, isPresented: $presented,
                               placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search the wire") { filter in
                Label(filter.title, systemImage: filter.symbol)
            }
        } else {
            content
        }
    }
}

private struct ConditionalDockGesture: ViewModifier {
    let enabled: Bool
    let excludedFrame: DockFrame
    let onInteraction: () -> Void

    @ViewBuilder func body(content: Content) -> some View {
        if enabled {
            content.gesture(DockBackgroundInteraction(excludedFrame: excludedFrame, onInteraction: onInteraction))
        } else {
            content
        }
    }
}

struct FeedView: View {
    @Environment(\.scenePhase) private var phase
    @Environment(\.marketSearchTab) private var marketSearchTab
    @State private var store = FeedStore.shared
    @State private var settings = false
    @State private var showingSaved = false
    @State private var portfolio = false
    @State private var dock = DockDetent.peek
    @State private var dockFrame = DockFrame()
    @State private var quoteRoute: MarketSymbol?
    @State private var dataRoute: DataRoute?
    @State private var marketDepth: Int?
    @State private var asking: AskContext?
    @State private var askPrompt = ""
    @State private var watchlist = Watchlist.shared
    @State private var board = MarketBoard.shared
    @State private var search = ""
    @State private var searchPresented = false
    @State private var storySuggestions = StorySuggestions()
    @State private var homeClock = Date.now
    @State private var alertSymbol: MarketSymbol?
    @State private var skyScroll = SkyScroll()
    @AppStorage("headlinesOnly") private var headlinesOnly = false
    @AppStorage("feedLayout") private var feedLayout = "wire"
    @AppStorage("homeOrder") private var homeOrder = "marketsFirst"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isWireLayout: Bool { feedLayout != "editorial" }

    private func openStory(_ story: Story) {
        store.path.append(story)
    }

    private var hidesMarketDock: Bool {
        TerminalExploreVisibility.shared.isVisible || DataScreen.designedPaths.contains(dataRoute?.path ?? "")
    }

    private var selectionAnimation: Animation { reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.38, bounce: 0.18) }

    private var subtitle: String {
        guard store.configured else { return "Not connected" }
        return "\(homeClock.formatted(.dateTime.weekday(.wide))) · \(MarketStatusLine.status(at: homeClock))"
    }

    private var todayScreen: String {
        let headlines = store.stories.prefix(8).map { "- \($0.title) (\($0.source))" }.joined(separator: "\n")
        return "The Today home screen (\(subtitle)), a news feed. Top headlines:\n\(headlines)"
    }

    private var showsHome: Bool { search.isEmpty && store.filters.isEmpty }

    private var navigation: some View {
        NavigationStack(path: $store.path) {
            Group {
                List {
                    if showsHome {
                        MarketStatusLine(now: homeClock, onQuote: { open(quote: $0) })
                            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 5, trailing: 16))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                    }
                    if !store.configured && store.stories.isEmpty {
                        state("Connect to Newswire", message: "Add your server address in Settings to load stories.", icon: "antenna.radiowaves.left.and.right.slash")
                        Button("Open settings") { settings = true }
                    } else if !store.restored {
                        // The cache is read off the main thread in a few milliseconds; show nothing rather than flash a placeholder.
                        EmptyView()
                    } else if store.stories.isEmpty && (store.loading || (!store.hasLoaded && store.error == nil)) {
                        ProgressView("Loading…")
                            .frame(maxWidth: .infinity).padding(.vertical, 24)
                            .listRowBackground(Color.clear)
                    } else if store.stories.isEmpty && !store.loading && store.error == nil && store.hasLoaded {
                        if showsHome && store.category.isEmpty {
                            state("No stories yet", icon: "newspaper")
                        } else {
                            state("No matching stories", icon: "text.magnifyingglass")
                        }
                    }
                    if let error = store.error {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(error, systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.secondary)
                            Button("Retry") { Task { await store.sync(.replace) } }
                                .fontWeight(.semibold)
                        }
                        .font(.caption)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .homeCard()
                        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    }
                    if isWireLayout {
                        if showsHome && store.category.isEmpty {
                            let partition = store.wirePartition
                            let wireTrigger = store.cursor != nil ? (partition.wire.dropLast(12).last?.id ?? partition.wire.last?.id) : nil
                            if !partition.top.isEmpty {
                                WireSectionHeader(title: "Top Today", detail: nil)
                                    .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 3, trailing: 16))
                                    .listRowBackground(Color.clear)
                                    .listRowSeparator(.hidden)
                                ForEach(Array(partition.top.enumerated()), id: \.element.id) { index, story in
                                    Button { openStory(story) } label: {
                                        WireRow(story: story, rank: index + 1, isYours: store.yourStoryIDs.contains(story.id), now: homeClock)
                                    }
                                    .buttonStyle(.plain)
                                    .listRowInsets(EdgeInsets(top: 7, leading: 16, bottom: 7, trailing: 16))
                                    .listRowBackground(Color.clear)
                                    .listRowSeparator(.visible)
                                    .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                                }
                            }
                            ForEach(Array(partition.days.enumerated()), id: \.element.id) { dayIndex, day in
                                WireSectionHeader(
                                    title: dayIndex == 0 ? (day.isToday ? "Wire" : "Wire · \(day.label)") : day.label,
                                    detail: nil
                                )
                                .listRowInsets(EdgeInsets(top: dayIndex == 0 ? 12 : 10, leading: 16, bottom: 3, trailing: 16))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                                ForEach(day.stories) { story in
                                    Button { openStory(story) } label: {
                                        WireRow(story: story, isYours: store.yourStoryIDs.contains(story.id), now: homeClock)
                                    }
                                    .buttonStyle(.plain)
                                    .listRowInsets(EdgeInsets(top: 6.5, leading: 16, bottom: 6.5, trailing: 16))
                                    .listRowBackground(Color.clear)
                                    .listRowSeparator(.visible)
                                    .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                                    .onAppear {
                                        if story.id == wireTrigger { Task { await store.loadOlder() } }
                                    }
                                }
                            }
                        } else {
                            let olderTrigger = store.olderTriggerID
                            ForEach(store.stories) { story in
                                Button { openStory(story) } label: {
                                    WireRow(story: story, showDay: true, isYours: store.yourStoryIDs.contains(story.id), now: homeClock)
                                }
                                .buttonStyle(.plain)
                                .listRowInsets(EdgeInsets(top: 6.5, leading: 16, bottom: 6.5, trailing: 16))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.visible)
                                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                                .onAppear {
                                    if story.id == olderTrigger { Task { await store.loadOlder() } }
                                }
                            }
                        }
                    } else {
                        let olderTrigger = store.olderTriggerID
                        ForEach(store.stories) { story in
                            Button { openStory(story) } label: {
                                StoryRow(story: story, showSummary: !headlinesOnly, isYours: store.yourStoryIDs.contains(story.id))
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 12))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.visible)
                            .onAppear {
                                // Start the next page well before the end so scrolling never waits on the network.
                                if story.id == olderTrigger { Task { await store.loadOlder() } }
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .dockClearance()
                .listSectionSpacing(0)
                .listSectionSeparator(.hidden)
                .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: headlinesOnly)
                .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: feedLayout)
                .scrollEdgeEffectStyle(.soft, for: .all)
                .scrollContentBackground(.hidden)
                .background { TwilightSky(scroll: skyScroll) }
                .modifier(VisitTracking())
                .asksAbout(AskContext(screen: todayScreen))
                .refreshable { await store.sync(.replace) }
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.contentOffset.y + geometry.contentInsets.top < 24
                } action: { _, top in
                    store.atTop = top
                }
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    min(max(geometry.contentOffset.y + geometry.contentInsets.top, 0), SkyScroll.fadeDistance)
                } action: { _, offset in
                    skyScroll.offset = offset
                }
                .onScrollPhaseChange { _, phase in
                    Summarizer.shared.scrolling = phase.isScrolling
                }
                .task(id: store.stories.prefix(40).map(\.id)) {
                    let partition = store.wirePartition
                    let queue = partition.top.isEmpty ? Array(store.stories.prefix(35)) : (partition.top + Array(partition.wire.prefix(30)))
                    WireHeadlineRewriter.shared.enqueue(queue, limit: 35)
                    Summarizer.shared.preload(store.stories, prioritized: partition.top)
                }
                .modifier(ConditionalWireSearch(presented: $searchPresented, text: $search, filters: $store.filters))
                .navigationDestination(for: Story.self) { story in
                    StoryDetail(story: story)
                        .asksAbout(AskContext(screen: "The story \"\(story.title)\" from \(story.source), published \(story.publishedAt.formatted(.dateTime.month().day().hour().minute())). Summary: \(story.summary.prefix(600))"))
                }
                .navigationDestination(for: MarketSymbol.self) { QuoteDetail(symbol: $0.id).id($0.id).dockClearance() }
                .navigationDestination(for: MarketOutlookRoute.self) { _ in MarketOutlookDetail().dockClearance() }
                .navigationDestination(for: ProactiveAgentRoute.self) { _ in ProactiveAgentView().dockClearance() }
                .navigationDestination(for: TradingDeskRoute.self) { TradingDeskView(initialSymbol: $0.symbol).dockClearance() }
                .navigationDestination(for: DataRoute.self) { route in
                    Group {
                        if DataScreen.designedPaths.contains(route.path) {
                            DataScreen(route: route).id(route.id)
                        } else {
                            DataScreen(route: route).id(route.id).dockClearance()
                        }
                    }
                    .asksAbout(AskContext(screen: "The Newswire data page \(route.path)" + (route.items.isEmpty ? "" : " with " + route.items.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: ", ")) + "."))
                }
                .navigationDestination(for: FeedDestination.self) { destination in
                    switch destination {
                    case .explore:
                        TerminalExploreView { token in
                            marketDepth = nil
                            open(quote: token)
                        }
                    case .quant:
                        QuantForecastView(pushed: true).dockClearance()
                    }
                }
                .navigationTitle(homeClock.formatted(.dateTime.month(.abbreviated).day()))
                .navigationSubtitle(subtitle)
                .navigationBarTitleDisplayMode(.large)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { store.path.append(TradingDeskRoute()) } label: {
                            Image(systemName: "chart.xyaxis.line").frame(width: 32, height: 32).contentShape(.rect)
                        }
                        .accessibilityLabel("Predictions and paper trading desk")
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { store.path.append(FeedDestination.quant) } label: {
                            Image(systemName: "waveform.path.ecg").frame(width: 32, height: 32).contentShape(.rect)
                        }
                        .accessibilityLabel("Return forecasts")
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button { store.path.append(TradingDeskRoute()) } label: { Label("Predictions & Paper Desk", systemImage: "chart.xyaxis.line") }
                            Button { store.path.append(FeedDestination.quant) } label: { Label("Return Forecasts", systemImage: "waveform.path.ecg") }
                            Button { store.path.append(MarketOutlookRoute()) } label: { Label("Market Outlook", systemImage: "chart.line.uptrend.xyaxis") }
                            Button { store.path.append(ProactiveAgentRoute()) } label: { Label("Proactive Agent", systemImage: "shield.lefthalf.filled") }
                            Divider()
                            Button { AppNavigator.shared.select(.portfolio) } label: { Label("Portfolio", systemImage: "briefcase") }
                            Button { settings = true } label: { Label("Settings", systemImage: "gearshape") }
                            Button { showingSaved = true } label: { Label("Saved Stories", systemImage: "bookmark") }
                            Divider()
                            Button { searchPresented = true } label: { Label("Search the Wire", systemImage: "magnifyingglass") }
                            Button {
                                feedLayout = isWireLayout ? "editorial" : "wire"
                            } label: {
                                Label(isWireLayout ? "Card View" : "Wire View", systemImage: isWireLayout ? "rectangle.grid.1x2" : "list.bullet.below.rectangle")
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .frame(width: 32, height: 32)
                                .contentShape(.rect)
                        }
                        .accessibilityLabel("More")
                    }
                }
            }
            .sheet(isPresented: $settings) { SettingsView(store: store) }
            .sheet(isPresented: $showingSaved) { SavedStoriesView() }
            .sheet(isPresented: $portfolio) { PortfolioView() }
            .sheet(item: $alertSymbol) { PriceAlertComposer(symbol: $0.id) }
            .sheet(item: $asking, onDismiss: { askPrompt = "" }) { AskSheet(context: $0, initialQuestion: askPrompt) }
        }
        .task(id: store.category + "|" + search + "|" + store.filters.map(\.id).joined(separator: "|") + "|" + store.serverURL) {
            store.query = search.trimmingCharacters(in: .whitespacesAndNewlines)
            store.reset()
            // Debounce typing only; category and filter taps load immediately.
            if !store.query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
            await store.ready()
            // Recent caches merge arrivals when the reader is at the top; stale caches fetch a fresh window.
            let stale = store.lastUpdated.map { $0.timeIntervalSinceNow < -3600 } ?? true
            await store.sync(stale ? .replace : .merge, quiet: true)
        }
        .task(id: phase) {
            if phase == .background {
                store.refreshAfterBackgrounding()
                FeedStore.scheduleRefresh()
                FeedStore.scheduleProcessing()
            }
            guard phase == .active else { return }
            homeClock = .now
            await store.ready()
            await store.rebuildPartition(now: homeClock)
            // Run independent foreground syncs in parallel so portfolio, alerts, and live activities don't wait behind feed sync.
            let age = store.lastUpdated.map { -$0.timeIntervalSinceNow } ?? .infinity
            let needsFeedSync = store.hasLoaded && age > 5
            let needsPortfolioSync = (PortfolioStore.shared.snapshot.updated ?? .distantPast).timeIntervalSinceNow < -300
            await PortfolioStore.shared.reloadFromKeychain()
            guard !Task.isCancelled else { return }
            GoalStore.shared.kick()
            await withTaskGroup(of: Void.self) { group in
                if needsFeedSync {
                    group.addTask { await store.sync(age > 3600 ? .replace : .merge, quiet: true) }
                }
                group.addTask { await PushDelegate.syncStockAlerts() }
                if needsPortfolioSync {
                    group.addTask { await PortfolioStore.shared.sync() }
                }
                group.addTask { await PriceWatchStore.shared.restoreActivities() }
            }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                let previousClock = homeClock
                homeClock = .now
                if !Calendar.current.isDate(previousClock, inSameDayAs: homeClock) {
                    await store.rebuildPartition(now: homeClock)
                }
                await store.sync(.merge, quiet: true)
                await PushDelegate.syncStockAlerts()
            }
        }
        .task(id: phase == .active ? watchlist.symbols : []) {
            guard phase == .active else { return }
            await store.rebuildPartition(now: homeClock)
            while !Task.isCancelled {
                await board.refresh(quotes: watchlist.symbols, sparks: watchlist.symbols)
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    var body: some View {
        navigation
        .modifier(ConditionalDockGesture(enabled: !marketSearchTab, excludedFrame: dockFrame) {
            if dock != .peek {
                withAnimation(selectionAnimation) { dock = .peek }
            }
        })
        .onChange(of: settings) { _, _ in dock = .peek }
        .onChange(of: portfolio) { _, _ in dock = .peek }
        .onChange(of: AppNavigator.shared.dismissModalsCount) { _, _ in
            settings = false
            showingSaved = false
            portfolio = false
            alertSymbol = nil
            asking = nil
            dock = .peek
        }
        .overlay {
            if marketSearchTab {
                StorySuggestionsReader(source: storySuggestions) { suggestedSymbols in
                    if !suggestedSymbols.isEmpty {
                        StorySymbolChips(symbols: suggestedSymbols) { open(quote: $0) }
                            .padding(.horizontal, 22)
                            .padding(.bottom, 8)
                            .frame(maxHeight: .infinity, alignment: .bottom)
                            .transition(.opacity)
                    }
                }
                .animation(.easeOut(duration: 0.18), value: storySuggestions.symbols)
            } else if !hidesMarketDock {
                StorySuggestionsReader(source: storySuggestions) { suggestedSymbols in
                    MarketDock(detent: $dock, onSelect: { symbol in
                        if symbol == TerminalExploreView.token {
                            withAnimation(selectionAnimation) { dock = .peek }
                            marketDepth = nil
                            store.path.append(FeedDestination.explore)
                            return
                        }
                        withAnimation(selectionAnimation) { dock = .medium }
                        open(quote: symbol)
                    }, onAsk: { question in
                        askPrompt = question
                        asking = .markets
                    }, onSuggestionSelect: { symbol in
                        withAnimation(selectionAnimation) { dock = .peek }
                        open(quote: symbol)
                    }, suggestedSymbols: suggestedSymbols, onFrameChange: { [dockFrame] in dockFrame.value = $0 })
                }
            }
        }
        .environment(\.feedStore, store)
        .environment(\.openURL, OpenURLAction { InAppWeb.handle($0) })
        #if DEBUG
        .task {
            if HomeBriefingDemo.active {
                for _ in 0..<20 where store.stories.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                await HomeBriefingDemo.install(stories: store.stories)
                homeClock = .now
            }
            if let index = CommandLine.arguments.firstIndex(of: "-priceAlert"), let symbol = CommandLine.arguments.dropFirst(index + 1).first {
                try? await Task.sleep(for: .seconds(1))
                alertSymbol = MarketSymbol(id: symbol)
            }
            if CommandLine.arguments.contains("-exploreDataTools") {
                try? await Task.sleep(for: .milliseconds(500))
                store.path.append(FeedDestination.explore)
            }
            if CommandLine.arguments.contains("-savedSheet") { showingSaved = true }
            if CommandLine.arguments.contains("-marketSearch") { dock = .large }
            if CommandLine.arguments.contains("-marketSearchMedium") { dock = .medium }
            if CommandLine.arguments.contains("-askMarkets") { asking = .markets }
            if let index = CommandLine.arguments.firstIndex(of: "-command"), let text = CommandLine.arguments.dropFirst(index + 1).first, let command = TerminalCommand.parse(text) {
                try? await Task.sleep(for: .seconds(1))
                open(quote: command.token)
            }
            if let index = CommandLine.arguments.firstIndex(of: "-quote"), let symbol = CommandLine.arguments.dropFirst(index + 1).first {
                try? await Task.sleep(for: .seconds(1))
                open(quote: symbol)
            }
            if let index = CommandLine.arguments.firstIndex(of: "-storyURL"), let link = CommandLine.arguments.dropFirst(index + 1).first.flatMap(URL.init(string:)) {
                try? await Task.sleep(for: .seconds(1))
                let title = CommandLine.arguments.dropFirst(index + 2).first ?? link.lastPathComponent
                store.path = NavigationPath([Story(id: "debug", externalId: "debug", title: title, summary: "", body: "", source: link.host() ?? "", url: link,
                                    publishedAt: .now, receivedAt: .now, category: "markets", priority: "normal",
                                    tickers: TickerScanner.symbols(in: title), tags: ["headlines"], agent: "debug", imageUrl: nil)])
            }
        }
        #endif
        .onChange(of: store.path.count) { _, count in
            if let depth = marketDepth, count < depth {
                marketDepth = nil
                quoteRoute = nil
                dataRoute = nil
            }
        }
    }

    private func open(quote symbol: String) {
        if let depth = marketDepth, store.path.count >= depth {
            store.path.removeLast(store.path.count - depth + 1)
        }
        if let route = DataRoute(token: symbol) {
            quoteRoute = nil
            dataRoute = route
            store.path.append(route)
        } else {
            dataRoute = nil
            let route = MarketSymbol(id: symbol)
            quoteRoute = route
            store.path.append(route)
        }
        marketDepth = store.path.count
    }

    private func state(_ title: String, message: String? = nil, icon: String) -> some View {
        Group {
            if let message {
                ContentUnavailableView {
                    Label(title, systemImage: icon)
                } description: { Text(message) }
            } else {
                ContentUnavailableView {
                    Label(title, systemImage: icon)
                }
            }
        }
        .listRowBackground(Color.clear)
    }
}
struct StoryRow: View {
    let story: Story
    var showSummary = true
    var isYoursOverride: Bool? = nil
    @AppStorage private var largeImage: Bool
    @Environment(\.feedStore) private var feedStore
    @State private var savedStories = SavedStories.shared
    /// Read from the summarizer's unobserved storage, then refreshed only for this row when its own results land
    /// (after scrolling settles), so the rest of the feed never re-renders.
    @State private var imageURL: URL?
    @State private var generated: String?
    @State private var hasVideo: Bool

    init(story: Story, showSummary: Bool = true, isYours: Bool? = nil) {
        self.story = story
        self.showSummary = showSummary
        self.isYoursOverride = isYours
        _largeImage = AppStorage(wrappedValue: story.priority == "breaking" || story.priority == "urgent", "largeStoryImage.\(story.id)")
        let key = story.url.absoluteString
        _imageURL = State(initialValue: Summarizer.shared.poster(for: story))
        _generated = State(initialValue: Summarizer.shared.summaries[key])
        _hasVideo = State(initialValue: Summarizer.shared.videos[key] != nil)
    }

    var body: some View {
        Group {
            if let imageURL {
                if showSummary && largeImage && !isSeen {
                    VStack(alignment: .leading, spacing: 12) {
                        details
                        Color.clear
                            .aspectRatio(16.0 / 9.0, contentMode: .fit)
                            .frame(maxHeight: 320)
                            .overlay { ThumbnailImage(url: imageURL, size: ThumbnailLoader.large) }
                            .overlay(alignment: .bottomLeading) { videoBadge }
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .accessibilityHidden(true)
                    }
                } else {
                    HStack(alignment: .center, spacing: 14) {
                        details.frame(maxWidth: .infinity, alignment: .leading)
                        Color.clear.frame(width: 96, height: 96)
                            .overlay { ThumbnailImage(url: imageURL, size: ThumbnailLoader.small) }
                            .overlay(alignment: .bottomLeading) { videoBadge }
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .accessibilityHidden(true)
                    }
                }
            } else {
                details
            }
        }
        .opacity(isSeen ? 0.5 : 1)
        .animation(.easeOut(duration: 0.25), value: isSeen)
        .accessibilityElement(children: .combine)
        .contextMenu {
            Button {
                savedStories.toggle(story, articleText: Summarizer.shared.texts[story.url.absoluteString])
            } label: {
                Label(savedStories.contains(story) ? "Remove Saved Story" : "Save Story",
                      systemImage: savedStories.contains(story) ? "bookmark.slash" : "bookmark")
            }
            if imageURL != nil && showSummary {
                Button {
                    largeImage.toggle()
                } label: {
                    Label(largeImage ? "Use thumbnail" : "Use large image", systemImage: largeImage ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }
            }
            Button { feedStore?.apply(.source(story.source)) } label: { Label("More from \(story.source)", systemImage: "newspaper") }
            if story.isBrain {
                Button { feedStore?.apply(.agent("brain")) } label: { Label("Only Brain picks", systemImage: "brain") }
            }
            ShareLink(item: story.url)
        }
        .onReceive(Summarizer.shared.updates(for: story.url.absoluteString)) {
            let key = story.url.absoluteString
            withAnimation(.easeOut(duration: 0.2)) {
                imageURL = Summarizer.shared.poster(for: story)
                generated = Summarizer.shared.summaries[key]
                hasVideo = Summarizer.shared.videos[key] != nil
            }
        }
    }

    @ViewBuilder private var videoBadge: some View {
        if hasVideo {
            Image(systemName: "play.fill")
                .font(.caption2.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 24, height: 24)
                .background(.black.opacity(0.45), in: .circle)
                .padding(6)
                .accessibilityLabel("Video")
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if unreadPriority == "urgent" {
                    Image(systemName: "bell.fill")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Urgent")
                }
                if isYoursOverride ?? HomeSymbols.isYours(story) {
                    Image(systemName: "star.circle.fill")
                        .font(.caption)
                        .foregroundStyle(Color.wireAccent)
                        .accessibilityLabel("Your symbol")
                }
                if story.isBrain {
                    Image(systemName: "brain")
                        .font(.caption)
                        .foregroundStyle(Color.wireAccent)
                        .accessibilityLabel("Brain pick")
                }
                if story.isTweet {
                    TweetByline(story: story)
                } else {
                    Text(story.source).font(.footnote.weight(.bold)).foregroundStyle(.secondary).lineLimit(1)
                }
                Text("·").foregroundStyle(.tertiary)
                Text(story.publishedAt.wireAge).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
            }
            headline
                .font(.title3.weight(.semibold))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
            if showSummary, let generated {
                Text("\(Text(Image(systemName: "text.line.3.summary")).foregroundStyle(.tertiary)) \(generated)")
                    .font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
            } else if showSummary, let teaser = story.feedSummary {
                Text(teaser).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
            }
            StoryTickerPills(story: story)
        }
    }

    private var isSeen: Bool { ReadState.shared.contains(story) }
    private var unreadPriority: String { isSeen ? "normal" : story.priority }

    private var headline: Text {
        switch unreadPriority {
        case "breaking": Text("\(Text(Image(systemName: "bell.badge.fill")).foregroundStyle(.red)) \(story.title)")
        default: Text(story.title)
        }
    }
}

extension Date {
    var wireAge: String { wireAge(at: .now) }

    func wireAge(at now: Date, compactDays: Bool = false) -> String {
        let seconds = now.timeIntervalSince(self)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if seconds < 86400 { return "\(Int(seconds / 3600))h" }
        if compactDays { return "\(Int(seconds / 86400))d" }
        if Calendar.current.isDate(self, equalTo: now, toGranularity: .year) { return formatted(.dateTime.month(.abbreviated).day()) }
        return formatted(.dateTime.month(.abbreviated).day().year())
    }
}

struct StoryDetail: View {
    /// The publisher's page stands in while the article has no text of its own, or stays because the reader asked for it.
    private enum WebPage { case hidden, standIn, chosen }

    private struct QuoteBadge: Equatable {
        let symbol: String
        let changePercent: Double
    }

    private struct AnnotationKey: Equatable {
        let leadCount: Int
        let leadPrefix: String
        let textCount: Int
        let textPrefix: String
        let textSuffix: String
        let badges: [QuoteBadge]
    }

    private struct RelatedStories {
        let title: String
        let stories: [Story]
    }

    let story: Story
    @Environment(\.feedStore) private var feedStore
    @State private var loading: Bool
    @State private var attempt = 0
    @State private var rerender = false
    @State private var webPage = WebPage.hidden
    @State private var webPageReady = false
    @State private var moreDetail = false
    @State private var interaction: String?
    @State private var impact = StoryImpactStore()
    @State private var savedStories = SavedStories.shared
    @State private var selectedQuote: Quote?
    @State private var asking = false
    @State private var summaryTick = 0
    @State private var cachedAnnotationKey: AnnotationKey?
    @State private var cachedAnnotated: [AttributedString] = []
    @State private var cachedRelatedKey: String?
    @State private var cachedRelated: RelatedStories?

    init(story: Story) {
        self.story = story
        let key = story.url.absoluteString
        let hasText = !(Summarizer.shared.texts[key] ?? SavedStories.shared.offlineText(for: story) ?? "").isEmpty
        _loading = State(initialValue: story.opensInReader && !hasText)
    }
    private var key: String { story.url.absoluteString }
    private var quotes: [Quote] { QuoteStore.shared.quotes(for: story) }
    private var lead: String? {
        if story.isBrain && story.opensInReader && story.hasDistinctSummary { return StoryHTML.plainText(story.summary) }
        return glance == nil && !preparingGlance ? Summarizer.shared.summaries[key] : nil
    }
    private var glance: [String]? { Summarizer.shared.glances[key] }
    private var preparingGlance: Bool {
        !story.isBrain && Summarizer.shared.available && (Summarizer.shared.texts[key]?.count ?? 0) >= 400
            && !Summarizer.shared.unsummarizable.contains(key)
    }
    private var rawArticleText: String {
        Summarizer.shared.texts[key] ?? savedStories.offlineText(for: story) ?? ""
    }
    private var articleSignature: String {
        let text = rawArticleText
        return "\(text.count)|\(text.prefix(48))|\(text.suffix(48))"
    }
    private var excerpt: [String] {
        Array(rawArticleText.split(separator: "\n").map(String.init))
    }
    private var currentRelatedKey: String {
        "\(story.id)|\(feedStore?.stories.count ?? 0)|\(feedStore?.stories.first?.id ?? "")"
    }
    private func annotationKey(lead: String?, text: String, quotes: [Quote]) -> AnnotationKey {
        AnnotationKey(
            leadCount: lead?.count ?? -1,
            leadPrefix: lead.map { String($0.prefix(32)) } ?? "",
            textCount: text.count,
            textPrefix: String(text.prefix(48)),
            textSuffix: String(text.suffix(48)),
            badges: quotes.map { QuoteBadge(symbol: $0.symbol, changePercent: $0.changePercent) }
        )
    }
    var body: some View {
        // Only re-render when *this* story's summarizer data changes, not when background preloads finish other stories.
        let _ = summaryTick
        let rawText = self.rawArticleText
        let excerpt = Array(rawText.split(separator: "\n").map(String.init))
        let lead = self.lead
        let quotes = self.quotes
        let currentAnnotationKey = annotationKey(lead: lead, text: rawText, quotes: quotes)
        let annotated = (cachedAnnotationKey == currentAnnotationKey && cachedAnnotated.count == excerpt.count + 1)
            ? cachedAnnotated
            : QuoteInline.annotate([lead ?? ""] + excerpt, quotes: quotes)
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if story.isTweet {
                    categoryRow
                    TweetCard(story: story, poster: Summarizer.shared.poster(for: story))
                } else if Summarizer.shared.videos[key] == nil, let hero = Summarizer.shared.poster(for: story) {
                    articleHeader(cover: true)
                        .padding(20)
                        .frame(maxWidth: .infinity, minHeight: 370, alignment: .bottomLeading)
                        .background {
                            ThumbnailImage(url: hero, size: ThumbnailLoader.large)
                                .overlay {
                                    LinearGradient(colors: [.black.opacity(0.1), .black.opacity(0.94)], startPoint: .center, endPoint: .bottom)
                                }
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                        .environment(\.colorScheme, .dark)
                } else {
                    articleHeader(cover: false)
                }
                if !story.isTweet, let video = Summarizer.shared.videos[key] {
                    StoryVideoView(url: video, poster: Summarizer.shared.poster(for: story), page: story.url, title: Summarizer.shared.headline(for: story), source: story.source)
                }
                if !quotes.isEmpty {
                    QuoteStrip(quotes: quotes, selected: $selectedQuote, glass: true)
                        .transition(.opacity)
                } else if !story.tickers.isEmpty {
                    filterLinks(story.tickers.map(WireFilter.ticker), separator: "  ·  ")
                        .font(.system(.subheadline, design: .monospaced).weight(.semibold)).foregroundStyle(.secondary)
                }
                StoryImpactCard(impact.impact)
                if !story.isTweet, glance != nil || preparingGlance {
                    glanceCard.transition(.opacity)
                } else {
                    Divider()
                }
                if story.isTweet {
                } else if story.isBrain && story.opensInReader && story.hasDistinctSummary, lead != nil {
                    Text(annotated[0])
                        .font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                } else if lead != nil {
                    Text("\(Text(Image(systemName: "text.line.3.summary")).foregroundStyle(.tertiary)) \(Text(annotated[0]))")
                        .font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                }
                if story.isTweet {
                } else if story.opensInReader {
                    if !excerpt.isEmpty {
                        VStack(alignment: .leading, spacing: 14) {
                            ForEach(Array(excerpt.enumerated()), id: \.offset) { index, _ in
                                Text(annotated[index + 1]).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .font(.body).foregroundStyle(.primary.opacity(0.85)).lineSpacing(3)
                        .transition(.opacity)
                    } else if story.hasDistinctSummary && !story.isBrain {
                        Text(StoryHTML.plainText(story.summary)).fixedSize(horizontal: false, vertical: true)
                    } else if loading || webPage == .standIn {
                        Label("Loading…", systemImage: "doc.text").font(.subheadline).foregroundStyle(.secondary)
                    } else {
                        HStack(spacing: 12) {
                            Button { InAppWeb.open(story.url) } label: { Label("Open in Safari", systemImage: "safari") }
                                .buttonStyle(.borderedProminent)
                                .tint(Color.wireAccent)
                            Button { rerender = true; attempt += 1 } label: { Label("Try again", systemImage: "arrow.clockwise") }
                                .buttonStyle(.bordered)
                        }
                        .font(.subheadline.weight(.semibold))
                    }
                } else {
                    StoryBodyView(html: story.body.isEmpty ? story.summary : story.body, quotes: quotes)
                }
                if !story.tags.isEmpty, !story.opensInReader, !story.isTweet {
                    filterLinks(story.tags.map(WireFilter.tag), separator: "  ")
                        .font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                }
                sourceActions
                topicsNote
                relatedSection
            }.padding(20).frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
        }
        .overlay {
            if webPage != .hidden {
                ArticleWebPage(url: story.url) {
                    webPageReady = true
                } onArticle: { page in
                    var page = page
                    page.validated = true
                    Summarizer.shared.remember(page, for: story)
                    if webPage == .standIn { webPage = .hidden }
                } onFailure: {
                    webPage = .hidden
                }
                .ignoresSafeArea(.container, edges: .bottom)
                .background(Color(uiColor: .systemBackground), ignoresSafeAreaEdges: .all)
                .opacity(webPageReady ? 1 : 0)
                .allowsHitTesting(webPageReady)
                .accessibilityHidden(!webPageReady)
                .transition(.opacity)
                .onDisappear { webPageReady = false }
            }
        }
        .animation(.easeOut(duration: 0.2), value: webPage)
        .animation(.easeOut(duration: 0.2), value: webPageReady)
        .dockClearance()
        #if DEBUG
        .defaultScrollAnchor(CommandLine.arguments.contains("-articlePreviewEnd") ? .bottom : .top)
        #endif
        .animation(.easeOut(duration: 0.2), value: excerpt)
        .animation(.easeOut(duration: 0.2), value: loading)
        .animation(.easeOut(duration: 0.2), value: quotes)
        .onAppear { CurrentScreen.shared.story = story }
        .onDisappear {
            if CurrentScreen.shared.story == story { CurrentScreen.shared.story = nil }
        }
        .task(id: story.id) {
            await QuoteStore.shared.load(story)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                guard !Task.isCancelled else { break }
                await QuoteStore.shared.refresh(story)
            }
        }
        .navigationDestination(item: $selectedQuote) { QuoteDetail(symbol: $0.symbol).dockClearance() }
        .sheet(isPresented: $asking) { AskSheet() }
        .onReceive(Summarizer.shared.updates(for: key)) {
            summaryTick += 1
        }
        .task { await impact.follow(.story(story.id)) }
        .onAppear {
            if cachedAnnotationKey != currentAnnotationKey {
                cachedAnnotated = annotated
                cachedAnnotationKey = currentAnnotationKey
            }
            if cachedRelatedKey != currentRelatedKey {
                cachedRelated = Self.computeRelated(for: story, in: feedStore?.stories)
                cachedRelatedKey = currentRelatedKey
            }
        }
        .onChange(of: currentAnnotationKey) { _, nextKey in
            if cachedAnnotationKey != nextKey {
                cachedAnnotated = QuoteInline.annotate([lead ?? ""] + excerpt, quotes: quotes)
                cachedAnnotationKey = nextKey
            }
        }
        .onChange(of: currentRelatedKey) { _, nextKey in
            if cachedRelatedKey != nextKey {
                cachedRelated = Self.computeRelated(for: story, in: feedStore?.stories)
                cachedRelatedKey = nextKey
            }
        }
        .task(id: attempt) {
            let reload = rerender
            defer { loading = false; rerender = false }
            if !reload {
                if let saved = savedStories.offlineText(for: story),
                   Summarizer.shared.texts[key] == nil,
                   ArticleQuality.assess(saved) != .invalid,
                   !ArticleQuality.needsSignIn(saved) {
                    Summarizer.shared.restoreOffline(saved, for: story)
                }
                if !(Summarizer.shared.texts[key] ?? "").isEmpty {
                    loading = false
                    return
                }
            }
            guard story.opensInReader else { loading = false; return }
            loading = true
            await Summarizer.shared.load()
            if !rerender, let pending = Summarizer.shared.pendingPreload(story) { await pending.value }
            guard story.opensInReader, Summarizer.shared.needsArticle(story) || rerender else { return }
            if !rerender, BlockedHosts.contains(story.url) { return }
            if !rerender, Summarizer.shared.unextractable.contains(key), !Summarizer.shared.hasNativeContent(for: story) {
                webPage = .standIn
                return
            }
            let useBrowser = rerender
            // A publisher that has not answered by now is quicker to read from its own page.
            let standIn = Task {
                try? await Task.sleep(for: .seconds(1.2))
                if !Task.isCancelled, !Summarizer.shared.hasNativeContent(for: story), webPage == .hidden { webPage = .standIn }
            }
            defer { standIn.cancel() }
            let target = story
            if let page = await Summarizer.page(story.url, render: useBrowser, force: useBrowser, onPartial: { partial in
                await MainActor.run { Summarizer.shared.applyPartial(partial, for: target) }
            }), ArticleQuality.assess(page.text) != .invalid {
                Summarizer.shared.remember(page, for: story, reload: useBrowser)
                if webPage == .standIn { webPage = .hidden }
                // A teaser or a real brief: only the page itself can tell which.
                if !useBrowser, ArticleQuality.assess(page.text) != .usable, var full = await RenderedPage.load(story.url), full.text.count >= page.text.count {
                    full.validated = true
                    Summarizer.shared.remember(full, for: story)
                }
            } else if self.excerpt.isEmpty {
                Summarizer.shared.markUnextractable(story)
                if !Summarizer.shared.hasNativeContent(for: story), webPage == .hidden { webPage = .standIn }
            }
        }
        .task(id: articleSignature) {
            if savedStories.contains(story), let article = Summarizer.shared.texts[key] {
                savedStories.updateOfflineText(article, for: story)
            }
            await QuoteStore.shared.scan(story, article: rawArticleText)
        }
        .task(id: articleSignature) {
            guard !story.isBrain else { return }
            async let d: Void = Summarizer.shared.digest(story)
            async let b: Void = Summarizer.shared.brief(story)
            _ = await (d, b)
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            guard let filter = WireFilter(url: url) else { return .systemAction }
            feedStore?.apply(filter)
            return .handled
        })
        .scrollEdgeEffectStyle(.soft, for: .all)
        .task {
            // Give the reader a moment before dimming/collapsing the row in the feed.
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            ReadState.shared.mark(story)
        }
        .onAppear {
            if interaction == nil { interaction = story.interaction }
        }
        .task {
            guard story.isBrain else { return }
            _ = await feedStore?.brain(story, action: "view")
        }
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { asking = true } label: { Image(systemName: "message") }
                    .accessibilityLabel("Ask about this story")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    withAnimation(.easeOut(duration: 0.18)) {
                        savedStories.toggle(story, articleText: Summarizer.shared.texts[key])
                    }
                } label: {
                    Image(systemName: savedStories.contains(story) ? "bookmark.fill" : "bookmark")
                        .contentTransition(.symbolEffect(.replace))
                }
                .accessibilityLabel(savedStories.contains(story) ? "Remove saved story" : "Save story")
                .sensoryFeedback(.success, trigger: savedStories.contains(story))
            }
            if story.isBrain {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        reactionButton("like", title: "Like", symbol: "hand.thumbsup")
                        reactionButton("save", title: "Save", symbol: "bookmark")
                        reactionButton("dislike", title: "Less like this", symbol: "hand.thumbsdown")
                    } label: {
                        Image(systemName: reactionSymbol).contentTransition(.symbolEffect(.replace))
                    }
                    .sensoryFeedback(.success, trigger: interaction) { _, new in new != nil }
                    .accessibilityLabel("Rate for Brain")
                }
            }
            if ["http", "https"].contains(story.url.scheme?.lowercased() ?? "") {
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: story.url)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if canReload {
                            Button {
                                rerender = true
                                attempt += 1
                            } label: { Label("Reload Article", systemImage: "arrow.clockwise") }
                            .disabled(loading)
                        }
                        Button { webPage = webPage == .hidden ? .chosen : .hidden } label: {
                            webPage == .hidden ? Label("Show Web Page", systemImage: "safari") : Label("Show Article", systemImage: "doc.text")
                        }
                    } label: {
                        Image(systemName: loading && rerender ? "arrow.clockwise" : "ellipsis")
                            .symbolEffect(.rotate, options: .repeating, isActive: loading && rerender)
                    }
                    .accessibilityLabel("More")
                }
            }
        }
    }

    private func articleHeader(cover: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            categoryRow
            Text(Summarizer.shared.headline(for: story))
                .font((cover ? Font.title : .title2).weight(.bold))
                .fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                filterButton(.source(story.source)) {
                    Text(story.source).fontWeight(.semibold).foregroundStyle(.primary).lineLimit(1)
                }
                Text("·").foregroundStyle(.tertiary)
                Text(story.publishedAt, format: .dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
                    .foregroundStyle(.secondary).lineLimit(1)
            }
            .font(.subheadline)
        }
    }

    private var categoryRow: some View {
        HStack(spacing: 6) {
            filterButton(.category(story.category)) { Text(story.category.uppercased()) }
            if story.priority != "normal" {
                Text("/").foregroundStyle(.tertiary)
                filterButton(.priority(story.priority)) {
                    Text(story.priority.uppercased())
                        .foregroundStyle(story.priority == "breaking" ? Color.red : Color.secondary)
                }
            }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.secondary)
    }

    private var glanceCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Divider()
            Text("Summary")
                .font(.headline)
                .foregroundStyle(.primary)
            if let glance {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(glance.enumerated()), id: \.offset) { _, point in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Circle().fill(.tertiary).frame(width: 5, height: 5).alignmentGuide(.firstTextBaseline) { $0[.bottom] + 3 }
                            Text(point).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .font(.callout)
                let brief = Summarizer.shared.briefs[key]
                if moreDetail {
                    Group {
                        if let brief {
                            Text(brief).foregroundStyle(.secondary).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                        } else {
                            Text("Summarizing…").foregroundStyle(.tertiary)
                        }
                    }
                    .font(.callout).padding(.top, 2).transition(.opacity)
                }
                if brief != nil || (Summarizer.shared.texts[key]?.count ?? 0) >= 800 {
                    Button {
                        withAnimation(.easeOut(duration: 0.2)) { moreDetail.toggle() }
                    } label: {
                        Label(moreDetail ? "Show Less" : "Show More", systemImage: moreDetail ? "chevron.up" : "chevron.down")
                            .labelStyle(.titleAndIcon)
                    }
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Color.wireAccent).buttonStyle(.plain)
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text("A short line standing in for the first point of the summary")
                    Text("Another line standing in for a point")
                    Text("A third, shorter placeholder line")
                }
                .font(.callout).redacted(reason: .placeholder)
                .phaseAnimator([0.35, 0.7]) { view, opacity in view.opacity(opacity) } animation: { _ in .easeInOut(duration: 0.9) }
                .accessibilityLabel("Summarizing")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.bottom, 4)
        .animation(.easeOut(duration: 0.2), value: glance)
    }

    private static func computeRelated(for story: Story, in all: [Story]?) -> RelatedStories? {
        guard let all else { return nil }
        let tickers = Set(story.tickers), topics = Set(story.matchedTopics), tags = Set(story.tags).subtracting(["headlines"])
        let others = all.filter { $0.id != story.id && $0.url != story.url && $0.title != story.title }
        let scored = others.map { other -> (Story, Int) in
            let score = 3 * tickers.intersection(other.tickers).count + 2 * topics.intersection(other.matchedTopics).count
                + tags.intersection(other.tags).count
            return (other, score)
        }
        .filter { $0.1 >= 2 }
        .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.publishedAt > $1.0.publishedAt }
        if !scored.isEmpty { return RelatedStories(title: "Related", stories: scored.prefix(3).map(\.0)) }
        let sameCategory = others.filter { $0.category == story.category }.sorted { $0.publishedAt > $1.publishedAt }
        return sameCategory.isEmpty ? nil : RelatedStories(title: "More in \(story.category.capitalized)", stories: Array(sameCategory.prefix(3)))
    }

    @ViewBuilder private var relatedSection: some View {
        let related = cachedRelatedKey == currentRelatedKey
            ? cachedRelated
            : Self.computeRelated(for: story, in: feedStore?.stories)
        if let related {
            VStack(alignment: .leading, spacing: 0) {
                Text(related.title).font(.title3.weight(.semibold)).padding(.bottom, 6)
                ForEach(Array(related.stories.enumerated()), id: \.element.id) { index, other in
                    if index > 0 { Divider() }
                    Button {
                        feedStore?.path.append(other)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("\(other.source) · \(other.publishedAt.wireAge)")
                                .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                            Text(other.title).font(.body.weight(.semibold)).foregroundStyle(.primary)
                                .multilineTextAlignment(.leading).lineLimit(3)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 12)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 8)
        }
    }

    @ViewBuilder private var topicsNote: some View {
        let topics = story.matchedTopics
        if !topics.isEmpty {
            Text("Matched: \(topics.formatted(.list(type: .and)))")
                .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var sourceActions: some View {
        if story.isTweet {
            Link(destination: story.url) {
                HStack {
                    Text("View on X").font(.subheadline.weight(.semibold)).foregroundStyle(Color.wireAccent)
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.right").font(.subheadline.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 14, style: .continuous))
            }
        } else if !loading || !excerpt.isEmpty, ["http", "https"].contains(story.url.scheme?.lowercased() ?? "") {
            Button {
                rerender = true
                attempt += 1
            } label: {
                HStack(spacing: 12) {
                    Text("Load full story in Newswire").font(.subheadline.weight(.semibold)).foregroundStyle(Color.wireAccent)
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.right").font(.subheadline.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(.fill.quaternary, in: .rect(cornerRadius: 14))
                .contentShape(.rect(cornerRadius: 14))
            }
            .buttonStyle(.plain)
            .padding(.top, 4)
        }
    }

    private var canReload: Bool { story.opensInReader }

    private var reactionSymbol: String {
        switch interaction {
        case "like": "hand.thumbsup.fill"
        case "save": "bookmark.fill"
        case "dislike": "hand.thumbsdown.fill"
        default: "hand.thumbsup"
        }
    }

    private func reactionButton(_ type: String, title: String, symbol: String) -> some View {
        let active = interaction == type
        return Button {
            let previous = interaction
            interaction = active ? nil : type
            Task {
                if await feedStore?.brain(story, action: "interaction", body: ["type": active ? "none" : type]) == nil { interaction = previous }
            }
        } label: {
            Label(active ? "Undo \(title.lowercased())" : title, systemImage: active ? symbol + ".fill" : symbol)
        }
    }

    private func filterButton(_ filter: WireFilter, @ViewBuilder label: () -> some View) -> some View {
        Button { feedStore?.apply(filter) } label: { label() }
            .buttonStyle(.plain)
            .padding(.vertical, 12)
            .contentShape(.rect)
            .padding(.vertical, -12)
    }

    private func filterLinks(_ filters: [WireFilter], separator: String) -> Text {
        var text = AttributedString()
        for (index, filter) in filters.enumerated() {
            if index > 0 { text += AttributedString(separator) }
            var part = AttributedString(filter.title)
            part.link = filter.url
            text += part
        }
        return Text(text)
    }
}

private struct SavedStoriesView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var saved = SavedStories.shared
    @State private var search = ""

    private var results: [SavedStory] { saved.search(search) }

    var body: some View {
        NavigationStack {
            List {
                if !results.isEmpty {
                    ForEach(results) { item in
                        NavigationLink(value: item.story) {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.story.title).font(.headline).lineLimit(3)
                                Text("\(item.story.source) · \(item.story.publishedAt, format: .dateTime.month(.abbreviated).day().year())")
                                    .font(.caption).foregroundStyle(.secondary)
                                if let summary = item.story.summary.nilIfEmpty {
                                    Text(StoryHTML.plainText(summary)).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                                }
                            }.padding(.vertical, 4)
                        }
                    }
                    .onDelete { offsets in
                        for item in offsets.map({ results[$0] }) { saved.remove(item.story) }
                    }
                }
            }
            .listStyle(.plain)
            .overlay {
                if results.isEmpty {
                    if search.isEmpty {
                        ContentUnavailableView("No Saved Stories", systemImage: "bookmark")
                    } else {
                        ContentUnavailableView.search(text: search)
                    }
                }
            }
            .searchable(text: $search, prompt: "Search saved stories")
            .navigationDestination(for: Story.self) { StoryDetail(story: $0) }
            .navigationTitle("Saved")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
            .scrollEdgeEffectStyle(.soft, for: .all)
        }
    }
}

private struct SavedStoriesPreview: View {
    @State private var saved = SavedStories.shared
    private let fixtures = SavedStoriesPreview.fixtures

    var body: some View {
        NavigationStack {
            List {
                Section("Fixtures") {
                    ForEach(fixtures) { story in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(story.isBrain ? "BRAIN" : "WIRE").font(.caption.monospaced()).foregroundStyle(.secondary)
                                Text(story.title).font(.headline)
                            }
                            Spacer()
                            Button {
                                saved.toggle(story, articleText: "Offline fixture article for \(story.title). " + String(repeating: "Verified saved text. ", count: 80))
                            } label: {
                                Image(systemName: saved.contains(story) ? "bookmark.fill" : "bookmark")
                            }
                            .accessibilityLabel(saved.contains(story) ? "Remove saved story" : "Save story")
                        }
                    }
                }
                Section("Saved (\(saved.items.count))") {
                    ForEach(saved.items) { item in
                        NavigationLink(value: item.story) {
                            VStack(alignment: .leading) {
                                Text(item.story.title)
                                Text(item.story.isBrain ? "Brain" : item.story.source).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .onDelete { offsets in
                        for item in offsets.map({ saved.items[$0] }) { saved.remove(item.story) }
                    }
                }
            }
            .navigationDestination(for: Story.self) { StoryDetail(story: $0) }
            .navigationTitle("Saved Stories Preview")
        }
    }

    private static let fixtures: [Story] = [
        Story(id: "preview:ordinary", externalId: "preview:ordinary", title: "Fixture: Federal Reserve holds rates",
              summary: "A deterministic ordinary wire story for bookmark testing.", body: "Offline fixture content.", source: "Newswire Preview",
              url: URL(string: "https://example.com/newswire-preview-rates")!, publishedAt: .now, receivedAt: .now,
              category: "economy", priority: "normal", tickers: ["SPY"], tags: ["preview"], agent: "wire", imageUrl: nil),
        Story(id: "brain:preview:saved", externalId: "brain:preview:saved", title: "Fixture: Brain market signal",
              summary: "A deterministic Brain story for bookmark testing.", body: "Offline Brain fixture content.", source: "Newswire Brain Preview",
              url: URL(string: "https://example.com/newswire-preview-brain")!, publishedAt: .now, receivedAt: .now,
              category: "markets", priority: "normal", tickers: ["AAPL"], tags: ["preview"], agent: "brain", imageUrl: nil)
    ]
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

struct SafariView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.entersReaderIfAvailable = true
        let controller = SFSafariViewController(url: url, configuration: configuration)
        return controller
    }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

nonisolated struct TweetData: Decodable, Sendable {
    struct User: Decodable, Sendable { let name: String?; let screen_name: String?; let is_blue_verified: Bool?; let verified: Bool?; let profile_image_url_https: String? }
    struct Photo: Decodable, Sendable { let url: String? }
    struct Video: Decodable, Sendable { let poster: String? }
    struct Quoted: Decodable, Sendable { let id_str: String?; let text: String?; let user: User?; let favorite_count: Int?; let reply_count: Int?; let created_at: String?; let photos: [Photo]? }
    struct Binding: Decodable, Sendable {
        struct Image: Decodable, Sendable { let url: String? }
        let string_value: String?; let image_value: Image?
    }
    struct Card: Decodable, Sendable { let binding_values: [String: Binding]? }
    let favorite_count: Int?, conversation_count: Int?, created_at: String?, text: String?, display_text_range: [Int]?
    let user: User?, photos: [Photo]?, video: Video?, quoted_tweet: Quoted?, card: Card?

    var fullText: String? {
        guard var text else { return nil }
        if let range = display_text_range, range.count == 2 {
            let scalars = Array(text.unicodeScalars)
            if range[0] <= range[1], range[1] <= scalars.count { text = String(String.UnicodeScalarView(scalars[range[0]..<range[1]])) }
        }
        let cleaned = text.replacing(/https:\/\/t\.co\/\w+/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }
}

@MainActor @Observable final class TweetLoader {
    static let shared = TweetLoader()
    private(set) var tweets: [String: TweetData] = [:]
    private var requested: Set<String> = []

    func load(id: String) async {
        guard tweets[id] == nil, requested.insert(id).inserted else { return }
        guard let url = URL(string: "https://cdn.syndication.twimg.com/tweet-result?id=\(id)&token=a"),
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let tweet = try? JSONDecoder().decode(TweetData.self, from: data) else {
            requested.remove(id)
            return
        }
        tweets[id] = tweet
    }
}

struct TweetByline: View {
    let story: Story
    @State private var loader = TweetLoader.shared
    private var live: TweetData? { loader.tweets[story.url.lastPathComponent] }

    var body: some View {
        HStack(spacing: 5) {
            if let raw = live?.user?.profile_image_url_https, let url = URL(string: raw.replacingOccurrences(of: "_normal", with: "_bigger")), url.scheme == "https" {
                ThumbnailImage(url: url, size: ThumbnailLoader.small)
                    .frame(width: 18, height: 18).background(.fill.tertiary).clipShape(.circle)
            }
            Text(live?.user?.name ?? story.source).font(.footnote.weight(.bold)).foregroundStyle(.secondary).lineLimit(1)
            if live?.user?.is_blue_verified == true || live?.user?.verified == true {
                Image(systemName: "checkmark.seal.fill").font(.caption2).foregroundStyle(.blue)
            }
            if live?.user?.name != nil { Text(live?.user?.screen_name.map { "@\($0)" } ?? story.source).font(.footnote).foregroundStyle(.tertiary).lineLimit(1) }
        }
        .task(id: story.id) { await loader.load(id: story.url.lastPathComponent) }
    }
}

struct TweetCard: View {
    let story: Story
    let poster: URL?
    @State private var loader = TweetLoader.shared
    @Environment(\.openURL) private var openURL

    private var tweetID: String { story.url.lastPathComponent }
    private var live: TweetData? { loader.tweets[tweetID] }

    private var parts: (text: String, quote: String?) {
        let blocks = StoryHTML.plainText(story.summary).components(separatedBy: "\n\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let quote = blocks.first { $0.hasPrefix("Quoting @") }
        let text = blocks.filter { !$0.hasPrefix("Quoting @") }.joined(separator: "\n\n")
        return (live?.fullText ?? (text.isEmpty ? story.title : text), quote)
    }

    private func count(_ value: Int?) -> String? {
        guard let value, value > 0 else { return nil }
        return value.formatted(.number.notation(.compactName))
    }

    private func remote(_ raw: String?) -> URL? { raw.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil } }

    private var avatar: URL? { remote(live?.user?.profile_image_url_https?.replacingOccurrences(of: "_normal", with: "_bigger")) }
    private var photos: [URL] { (live?.photos ?? []).compactMap { remote($0.url) } }
    private var cardBindings: [String: TweetData.Binding] { live?.card?.binding_values ?? [:] }

    @ViewBuilder private func media(_ url: URL, height: CGFloat, play: Bool = false) -> some View {
        Color.clear.frame(height: height).frame(maxWidth: .infinity)
            .overlay { ThumbnailImage(url: url, size: ThumbnailLoader.large) }
            .overlay { if play { Image(systemName: "play.fill").font(.title2).padding(18).glassEffect(.regular, in: .circle) } }
            .clipShape(.rect(cornerRadius: 14, style: .continuous))
            .accessibilityHidden(true)
    }

    @ViewBuilder private func quotedCard(_ quoted: TweetData.Quoted, text: String) -> some View {
        let link = quoted.id_str.flatMap { id in URL(string: "https://x.com/\(quoted.user?.screen_name ?? "i")/status/\(id)") }
        let photo = quoted.photos?.first?.url.flatMap(remote)
        let body = VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if let quotedAvatar = remote(quoted.user?.profile_image_url_https?.replacingOccurrences(of: "_normal", with: "_bigger")) {
                    ThumbnailImage(url: quotedAvatar, size: ThumbnailLoader.small)
                        .frame(width: 24, height: 24).background(.fill.tertiary).clipShape(.circle)
                } else {
                    Circle().fill(.fill.tertiary).frame(width: 24, height: 24)
                }
                Text(quoted.user?.name ?? "").font(.subheadline.weight(.semibold)).lineLimit(1)
                if quoted.user?.is_blue_verified == true || quoted.user?.verified == true {
                    Image(systemName: "checkmark.seal.fill").font(.caption).foregroundStyle(.blue)
                }
                Text("@\(quoted.user?.screen_name ?? "")").font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Text(text.replacing(/https:\/\/t\.co\/\w+/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)).font(.subheadline)
            if let photo { media(photo, height: 150) }
            if let likes = count(quoted.favorite_count) {
                Label(likes, systemImage: "heart").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.quaternary))
        if let link { Link(destination: link) { body }.buttonStyle(.plain) } else { body }
    }

    var body: some View {
        let parts = parts
        let name = live?.user?.name
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Group {
                    if let avatar {
                        ThumbnailImage(url: avatar, size: ThumbnailLoader.small)
                    } else {
                        Text(String(story.source.drop { $0 == "@" }.prefix(1)).uppercased()).font(.headline).foregroundStyle(.secondary)
                    }
                }
                .frame(width: 44, height: 44).background(.fill.tertiary).clipShape(.circle)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(name ?? story.source).font(.headline).lineLimit(1)
                        if live?.user?.is_blue_verified == true || live?.user?.verified == true {
                            Image(systemName: "checkmark.seal.fill").font(.subheadline).foregroundStyle(.blue)
                        }
                    }
                    if name != nil { Text(live?.user?.screen_name.map { "@\($0)" } ?? story.source).font(.subheadline).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 0)
                Text("𝕏").font(.title3.weight(.bold)).foregroundStyle(.secondary)
            }
            Text(parts.text).font(.title3).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            if let first = photos.first {
                VStack(spacing: 6) {
                    media(first, height: photos.count > 1 ? 180 : 240)
                    if photos.count > 1 {
                        HStack(spacing: 6) { ForEach(Array(photos.dropFirst().prefix(3)), id: \.self) { media($0, height: 110) } }
                    }
                }
            } else if let poster = live?.video?.poster.flatMap(remote) ?? poster {
                media(poster, height: 240, play: live?.video != nil)
            }
            if let quoted = live?.quoted_tweet, let text = quoted.text {
                quotedCard(quoted, text: text)
            } else if live == nil, let quote = parts.quote {
                let handle = quote.prefix { $0 != ":" }.replacingOccurrences(of: "Quoting ", with: "")
                VStack(alignment: .leading, spacing: 4) {
                    Text(handle).font(.subheadline.weight(.semibold))
                    Text(quote.drop { $0 != ":" }.dropFirst().trimmingCharacters(in: .whitespaces)).font(.subheadline).foregroundStyle(.secondary)
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.quaternary))
            }
            if photos.isEmpty, live?.video == nil, let domain = cardBindings["domain"]?.string_value {
                VStack(alignment: .leading, spacing: 2) {
                    Text(domain).font(.footnote).foregroundStyle(.secondary)
                    if let detail = cardBindings["description"]?.string_value { Text(detail).font(.subheadline).lineLimit(3) }
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.quaternary))
            }
            HStack(spacing: 18) {
                Text(story.publishedAt, format: .dateTime.hour().minute().month(.abbreviated).day().year())
                Spacer(minLength: 0)
                if let replies = count(live?.conversation_count) { Label(replies, systemImage: "bubble.left") }
                if let likes = count(live?.favorite_count) { Label(likes, systemImage: "heart") }
            }
            .font(.footnote).foregroundStyle(.secondary).labelStyle(.titleAndIcon)
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
        .contentShape(.rect(cornerRadius: 24, style: .continuous))
        .onTapGesture { openURL(story.url) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isLink)
        .accessibilityHint("Opens the post on X")
        .task(id: tweetID) { await loader.load(id: tweetID) }
    }
}

extension Story {
    var isTweet: Bool { tags.contains("x") && ["x.com", "twitter.com"].contains(url.host?.lowercased() ?? "") && url.path.contains("/status/") }
    var opensInReader: Bool { !isTweet && (tags.contains("headlines") || (isBrain && body.isEmpty)) && ["http", "https"].contains(url.scheme?.lowercased() ?? "") }
    private static let topicCache = NSCache<NSString, NSArray>()
    private nonisolated(unsafe) static let symbolCache = NSCache<NSString, NSArray>()

    /// Read for every feed story whenever a story detail or the home feed renders, so the regex result is kept per story.
    var matchedTopics: [String] {
        let key = "\(id)|\(body.count)" as NSString
        if let cached = Self.topicCache.object(forKey: key) as? [String] { return cached }
        var topics: [String] = []
        if let match = body.firstMatch(of: /Matched watchlist: ([^.]+)\./)?.1 {
            topics = match.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        }
        Self.topicCache.setObject(topics as NSArray, forKey: key)
        return topics
    }

    /// Symbols written in the headline and teaser, scanned once per story rather than on every home feed render.
    nonisolated var textSymbols: [String] {
        let key = "\(id)|\(title.count)|\(summary.count)" as NSString
        if let cached = Self.symbolCache.object(forKey: key) as? [String] { return cached }
        let symbols = TickerScanner.symbols(in: "\(title)\n\(summary)")
        Self.symbolCache.setObject(symbols as NSArray, forKey: key)
        return symbols
    }
    private static let feedSummaries = NSCache<NSString, NSString>()

    /// The cleaned teaser a feed row shows under the headline, or nil when it only repeats the headline. Parsing the
    /// HTML on every row render is costly while scrolling, so the result is kept per story.
    var feedSummary: String? {
        let key = "\(id)|\(summary.count)" as NSString
        if let cached = Self.feedSummaries.object(forKey: key) { return cached.length == 0 ? nil : cached as String }
        let text = hasDistinctSummary ? StoryHTML.plainText(summary) : ""
        Self.feedSummaries.setObject(text as NSString, forKey: key)
        return text.isEmpty ? nil : text
    }

    var hasDistinctSummary: Bool {
        let plain = StoryHTML.plainText(summary).lowercased().filter { $0.isLetter || $0.isNumber }
        let heading = title.lowercased().filter { $0.isLetter || $0.isNumber }
        return plain.count >= 25 && !heading.contains(plain) && !(plain.hasPrefix(heading) && plain.count < heading.count + 40)
    }
}

struct SettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @AppStorage("headlinesOnly") private var headlinesOnly = false
    @AppStorage("feedLayout") private var feedLayout = "wire"
    @AppStorage("homeOrder") private var homeOrder = "marketsFirst"
    let store: FeedStore
    var body: some View {
        NavigationStack {
            List {
                Section {
                    NavigationLink { PushSettingsView() } label: { SettingsLabel("Notifications", "bell.badge.fill", .red) }
                    NavigationLink { SessionAlertsView() } label: { SettingsLabel("Market Alerts", "clock.badge.fill", .orange) }
                    NavigationLink { PriceWatchView() } label: { SettingsLabel("Price Targets", "chart.line.uptrend.xyaxis", .blue) }
                }
                Section {
                    Picker(selection: $feedLayout) {
                        Text("Wire").tag("wire")
                        Text("Cards").tag("editorial")
                    } label: { SettingsLabel("Feed Style", "list.bullet.below.rectangle", .orange) }
                    if feedLayout == "editorial" {
                        Toggle(isOn: Binding(get: { !headlinesOnly }, set: { headlinesOnly = !$0 })) {
                            SettingsLabel("Show Summaries", "text.alignleft", .gray)
                        }
                    }
                    ColorPicker(selection: Binding(get: { Theme.shared.color }, set: { Theme.shared.custom = $0 }), supportsOpacity: false) {
                        SettingsLabel("Accent Color", "paintpalette.fill", Theme.shared.color)
                    }
                }
                Section {
                    NavigationLink { BrokerageSyncView() } label: { SettingsLabel("Brokerage Sync", "building.columns.fill", .green) }
                    NavigationLink { StockAISettings() } label: { SettingsLabel("Stock Questions", "cpu", .purple) }
                }
                Section {
                    NavigationLink { ConnectionSettingsView(store: store) } label: {
                        LabeledContent {
                            Text(store.serverURL.isEmpty ? "Not Set" : (URL(string: store.serverURL)?.host() ?? store.serverURL))
                                .lineLimit(1).truncationMode(.middle)
                        } label: { SettingsLabel("Server", "network", .gray) }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}

private struct SettingsLabel: View {
    let title: String
    let symbol: String
    let color: Color
    init(_ title: String, _ symbol: String, _ color: Color) { self.title = title; self.symbol = symbol; self.color = color }
    var body: some View {
        Label {
            Text(title)
        } icon: {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(color.gradient, in: .rect(cornerRadius: 7, style: .continuous))
        }
    }
}

private struct PushSettingsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("pushEnabled") private var pushEnabled = false
    @AppStorage("pushRegistrationStatus") private var registrationStatus = "Not enabled"
    @AppStorage("pushServerStatus") private var serverStatus = "Not synced"
    @State private var authorization = "Checking…"
    let preview: PushStatusPreview?

    init(preview: PushStatusPreview? = nil) {
        self.preview = preview
    }

    private var shownAuthorization: String { preview?.authorization ?? authorization }
    private var shownRegistration: String { preview?.registration ?? registrationStatus }
    private var shownServer: String { preview?.server ?? serverStatus }

    var body: some View {
        Form {
            Section {
                LabeledContent("iOS permission", value: shownAuthorization)
                LabeledContent("Apple registration", value: shownRegistration)
                LabeledContent("Newswire server", value: shownServer)
                Button(preview == nil && pushEnabled ? "Retry registration and sync" : "Enable alerts") {
                    Task {
                        if shownAuthorization == "Denied" {
                            guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
                            await UIApplication.shared.open(url)
                        } else {
                            await PushDelegate.enable()
                            await PushDelegate.syncStockAlerts()
                        }
                        await refreshAuthorization()
                    }
                }
                .disabled(preview != nil)
                if shownAuthorization == "Denied" {
                    Text("Allow notifications for Newswire in iOS Settings, then return here and retry.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } header: {
                Text("Alert delivery")
            } footer: {
                Text("Stock alerts track held positions. Topics below control news alerts.")
            }
            Section("News topics") {
                NavigationLink { AlertTopicsView() } label: { Label("Choose alert topics", systemImage: "slider.horizontal.3") }
            }
        }
        .navigationTitle("Notifications")
        .task { if preview == nil { await refreshAuthorization() } }
        .onChange(of: scenePhase) { _, phase in
            guard preview == nil else { return }
            guard phase == .active else { return }
            Task {
                await refreshAuthorization()
                if authorization == "Allowed" || authorization == "Provisional" || authorization == "Temporary" {
                    pushEnabled = true
                    await PushDelegate.enable()
                    await PushDelegate.syncStockAlerts()
                }
            }
        }
        .onChange(of: pushEnabled) { _, enabled in
            guard preview == nil else { return }
            if !enabled { registrationStatus = "Not enabled" }
        }
    }

    private func refreshAuthorization() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        authorization = switch status {
        case .notDetermined: "Not requested"
        case .denied: "Denied"
        case .authorized: "Allowed"
        case .provisional: "Provisional"
        case .ephemeral: "Temporary"
        @unknown default: "Unknown"
        }
    }
}

private enum PushStatusPreview {
    case denied, registrationFailed, syncFailed

    static var fromArguments: Self? {
        guard let index = CommandLine.arguments.firstIndex(of: "-notificationSetupPreview"),
              let raw = CommandLine.arguments.dropFirst(index + 1).first else { return nil }
        return switch raw {
        case "denied": .denied
        case "registration-failed": .registrationFailed
        case "sync-failed": .syncFailed
        default: nil
        }
    }

    var authorization: String {
        switch self {
        case .denied: "Denied"
        case .registrationFailed, .syncFailed: "Allowed"
        }
    }

    var registration: String {
        switch self {
        case .denied: "Not enabled"
        case .registrationFailed: "Apple registration failed: Unable to reach Apple Push Notification service."
        case .syncFailed: "Registered with Apple"
        }
    }

    var server: String {
        switch self {
        case .denied, .registrationFailed: "Not synced"
        case .syncFailed: "Sync failed: The Newswire server could not be reached."
        }
    }
}

#Preview("Notification setup") {
    NavigationStack { PushSettingsView(preview: .syncFailed) }
}

private struct ConnectionSettingsView: View {
    @Environment(\.dismiss) private var dismiss
    let store: FeedStore
    @State private var url = ""
    @State private var error: String?

    var body: some View {
        Form {
            Section("Server URL") {
                TextField("https://your-server", text: $url)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            Section {
                Text("Secure Enclave key (no password needed). Refreshes every 60s while open.")
            }.font(.footnote).foregroundStyle(.secondary)
            if let error { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle("Connection")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") {
                    let cleanURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard cleanURL.isEmpty || NewswireAPI.validatedURL(cleanURL) != nil else {
                        error = "Use an HTTPS URL without credentials, query, or fragment."
                        return
                    }
                    store.serverURL = cleanURL
                    UserDefaults.standard.set(cleanURL, forKey: "serverURL")
                    if UserDefaults.standard.bool(forKey: "pushEnabled") {
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                    dismiss()
                }
            }
        }
        .onAppear { url = store.serverURL }
    }
}

/// Ticker pills for a feed row. Quotes arrive in batches that the store holds back while the list scrolls, and each row
/// only redraws when one of its own symbols changed.
struct StoryTickerPills: View {
    let story: Story
    @State private var symbols: [String]
    @State private var quotes: [String: Quote]

    init(story: Story) {
        self.story = story
        let store = QuoteStore.shared
        let symbols = store.peekSymbols(for: story)
        _symbols = State(initialValue: symbols)
        _quotes = State(initialValue: store.peekQuotes(symbols))
    }

    var body: some View {
        Group {
            if !symbols.isEmpty { StoryQuoteStats(symbols: symbols, quotes: quotes) }
        }
        .onReceive(QuoteStore.shared.updates) { keys in
            let store = QuoteStore.shared
            guard keys.contains("#" + story.id) || !keys.isDisjoint(with: store.candidates(for: story)) else { return }
            let next = store.peekSymbols(for: story)
            let nextQuotes = store.peekQuotes(next)
            if next != symbols { symbols = next }
            if nextQuotes != quotes { quotes = nextQuotes }
        }
        .task(id: story.id) {
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            QuoteStore.shared.want(QuoteStore.shared.candidates(for: story))
        }
    }
}
