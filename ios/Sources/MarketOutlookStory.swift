import SwiftUI

nonisolated struct MarketOutlook: Codable, Equatable, Sendable {
    var headline: String
    var deck: String
    var body: String
    var tone: String
    var symbols: [String]
    var sources: [StockSource]
    var provider: String
    var model: String?
    var generatedAt: Date
    /// The next session boundary after generation: the close while the market is open, otherwise the next open.
    var validUntil: Date
    /// When the market pulse it was given was computed; nil when the pulse could not be fetched.
    var pulseAsOf: Date?
    var benchmarkSymbol: String?
    var benchmarkChangePct: Double?
    var benchmarkObservedAt: Date?
    var triggerStepPct: Double?
    var triggerDownPct: Double?
    var triggerUpPct: Double?
    var triggerReason: String?
    var triggerNote: String?

    var byline: String { model.map { "\(provider) · \($0)" } ?? provider }

    var triggerBandLabel: String? {
        guard let sym = benchmarkSymbol, let down = triggerDownPct, let up = triggerUpPct else { return nil }
        return "Watches \(sym) · re-checks at \(Self.signedPct(down)) / \(Self.signedPct(up))"
    }

    private static func signedPct(_ value: Double) -> String {
        let sign = value >= 0 ? "+" : ""
        return "\(sign)\(value.formatted(.number.precision(.fractionLength(2))))%"
    }

    func current(at now: Date) -> Bool { now < validUntil }
}

nonisolated struct MarketOutlookRemoteJob: Decodable, Equatable, Sendable {
    var id: String
    var status: String
    var startedAt: Date
    var updatedAt: Date
    var activity: String?
    var progressLog: [String]
    var thinking: String
    var streamingText: String
    var error: String?

    var active: Bool { status == "queued" || status == "running" }
}

nonisolated struct MarketOutlookRemoteStatus: Decodable, Equatable, Sendable {
    var workerAvailable: Bool
    var outlook: MarketOutlook?
    var job: MarketOutlookRemoteJob?
}

extension NewswireAPI {
    @concurrent func marketOutlookStatus() async throws -> MarketOutlookRemoteStatus {
        var request = URLRequest(url: baseURL.appending(path: "v1/market-outlook"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            if let apiError = try? JSONDecoder().decode(APIError.self, from: data) { throw apiError }
            throw WireError.status(response.statusCode)
        }
        return try Self.decoder().decode(MarketOutlookRemoteStatus.self, from: data)
    }

    @concurrent func requestMarketOutlook(force: Bool, model: String?, webSearch: Bool, reasoning: Bool, portfolioContext: String?, accessToken: String?) async throws -> MarketOutlookRemoteStatus {
        var request = URLRequest(url: baseURL.appending(path: "v1/market-outlook/request"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        var payload: [String: Any] = ["force": force, "web_search": webSearch, "reasoning": reasoning]
        if let model, !model.isEmpty { payload["model"] = model }
        if let portfolioContext, !portfolioContext.isEmpty { payload["portfolio_context"] = portfolioContext }
        if let accessToken, !accessToken.isEmpty { payload["access_token"] = accessToken }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            if let apiError = try? JSONDecoder().decode(APIError.self, from: data) { throw apiError }
            throw WireError.status(response.statusCode)
        }
        return try Self.decoder().decode(MarketOutlookRemoteStatus.self, from: data)
    }
}

/// Writes the home screen's market outlook as a full story, whenever the home screen is visible and the last one is out of date.
@MainActor @Observable final class MarketOutlookStore {
    static let shared = MarketOutlookStore()
    private static let key = "marketOutlook.v1"
    /// While the market is open, prices move enough that a morning outlook is stale by lunch.
    private static let openSessionAge: TimeInterval = 2 * 3600
    private static let retryDelay: TimeInterval = 10 * 60
    private static let maxRetryDelay: TimeInterval = 2 * 3600

    private(set) var outlook: MarketOutlook?
    private(set) var generating = false
    private(set) var activity: String?
    private(set) var progressLog: [String] = []
    private(set) var thinking = ""
    private(set) var streamingText = ""
    private(set) var startedAt: Date?
    private(set) var error: String?
    var canGenerate: Bool { isAvailable() }
    @ObservationIgnored private var lastFailure: Date?
    @ObservationIgnored private var failureStreak = 0
    /// Waits 10 minutes after the first failure, then doubles up to 2 hours, so a rate-limited server is not hit every minute.
    private var currentRetryDelay: TimeInterval {
        min(Self.maxRetryDelay, Self.retryDelay * pow(2, Double(max(0, failureStreak - 1))))
    }
    @ObservationIgnored private var chat: StockChat?
    @ObservationIgnored private var generationTask: Task<Void, Never>?
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let storageKey: String
    @ObservationIgnored private let fetchPulse: @MainActor () async -> MarketPulse?
    @ObservationIgnored private let makeChat: @MainActor () -> StockChat
    @ObservationIgnored private let modelName: @MainActor (StockChat) async -> String?
    @ObservationIgnored private let isAvailable: @MainActor () -> Bool
    @ObservationIgnored private let prefersMac: @MainActor () -> Bool
    @ObservationIgnored private let fetchRemoteStatus: @MainActor () async throws -> MarketOutlookRemoteStatus?
    @ObservationIgnored private let requestRemoteGeneration: @MainActor (_ force: Bool) async throws -> MarketOutlookRemoteStatus?
    @ObservationIgnored private let pollInterval: Duration
    @ObservationIgnored private let clock: () -> Date

    init(
        defaults: UserDefaults = .standard,
        storageKey: String = MarketOutlookStore.key,
        fetchPulse: @escaping @MainActor () async -> MarketPulse? = MarketOutlookStore.pulse,
        makeChat: @escaping @MainActor () -> StockChat = MarketOutlookStore.defaultChat,
        modelName: @escaping @MainActor (StockChat) async -> String? = MarketOutlookStore.defaultModel,
        isAvailable: @escaping @MainActor () -> Bool = MarketOutlookStore.defaultAvailable,
        prefersMac: @escaping @MainActor () -> Bool = MarketOutlookStore.defaultPrefersMac,
        fetchRemoteStatus: @escaping @MainActor () async throws -> MarketOutlookRemoteStatus? = MarketOutlookStore.defaultFetchRemoteStatus,
        requestRemoteGeneration: @escaping @MainActor (_ force: Bool) async throws -> MarketOutlookRemoteStatus? = MarketOutlookStore.defaultRequestRemoteGeneration,
        pollInterval: Duration = .milliseconds(1500),
        clock: @escaping () -> Date = { .now }
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
        self.fetchPulse = fetchPulse
        self.makeChat = makeChat
        self.modelName = modelName
        self.isAvailable = isAvailable
        self.prefersMac = prefersMac
        self.fetchRemoteStatus = fetchRemoteStatus
        self.requestRemoteGeneration = requestRemoteGeneration
        self.pollInterval = pollInterval
        self.clock = clock
        if let data = defaults.data(forKey: storageKey) {
            outlook = try? JSONDecoder().decode(MarketOutlook.self, from: data)
        }
    }

    func needsRefresh(at now: Date? = nil) -> Bool {
        let now = now ?? clock()
        guard let outlook else { return true }
        if !outlook.current(at: now) { return true }
        if MarketClock.session(on: now)?.contains(now) == true, now.timeIntervalSince(outlook.generatedAt) > Self.openSessionAge { return true }
        return false
    }

    func ensure(now: Date? = nil) {
        #if DEBUG
        if CommandLine.arguments.contains("-outlookGenerating") {
            loadGeneratingSample()
            return
        }
        if CommandLine.arguments.contains("-outlookSample") {
            loadSample()
            return
        }
        #endif
        let now = now ?? clock()
        guard !generating else { return }
        if prefersMac() {
            guard syncTask == nil else { return }
            syncTask = Task { [self] in
                defer { syncTask = nil }
                await syncFromMac(now: now)
            }
            return
        }
        guard needsRefresh(at: now), isAvailable() else { return }
        if let lastFailure, now.timeIntervalSince(lastFailure) < currentRetryDelay { return }
        startGeneration()
    }

    /// Starts generation in a store-owned task so view disappearance, tab switches, or scrolling cannot cancel it.
    @discardableResult
    func startGeneration(force: Bool = true) -> Task<Void, Never> {
        if let generationTask { return generationTask }
        #if DEBUG
        if CommandLine.arguments.contains("-outlookGenerating") {
            loadGeneratingSample()
            return Task {}
        }
        if CommandLine.arguments.contains("-outlookSample") {
            loadSample()
            return Task {}
        }
        #endif
        generating = true
        error = nil
        startedAt = clock()
        let initial = prefersMac() ? "Checking stocks and headlines…" : "Reading the market…"
        activity = initial
        progressLog = [initial]
        thinking = ""
        streamingText = ""
        let task = Task { [self] in
            if prefersMac() {
                await runMacGeneration(requestForce: force, triggerRequest: true)
            } else {
                await runGeneration()
            }
        }
        generationTask = task
        return task
    }

    func generate() async {
        await startGeneration().value
    }

    private func adoptOutlook(_ remote: MarketOutlook) {
        if let current = outlook, current.generatedAt > remote.generatedAt { return }
        outlook = remote
        lastFailure = nil
        failureStreak = 0
        if let data = try? JSONEncoder().encode(remote) { defaults.set(data, forKey: storageKey) }
    }

    private func applyRemoteJob(_ job: MarketOutlookRemoteJob) {
        startedAt = job.startedAt
        if let status = job.activity { activity = status }
        if !job.progressLog.isEmpty { progressLog = job.progressLog }
        if job.thinking != thinking { thinking = job.thinking }
        if job.streamingText != streamingText { streamingText = job.streamingText }
    }

    private func syncFromMac(now: Date) async {
        if let status = try? await fetchRemoteStatus() {
            if let remote = status.outlook { adoptOutlook(remote) }
            guard !generating else { return }
            if let job = status.job, job.active {
                generating = true
                error = nil
                applyRemoteJob(job)
                let task = Task { [self] in
                    await runMacGeneration(requestForce: false, triggerRequest: false)
                }
                generationTask = task
                return
            }
            if let job = status.job, job.status == "failed", let message = job.error {
                error = message
                if lastFailure == nil || job.updatedAt > lastFailure! {
                    lastFailure = job.updatedAt
                    failureStreak += 1
                }
            }
        }
        guard !generating, needsRefresh(at: now) else { return }
        if let lastFailure, now.timeIntervalSince(lastFailure) < currentRetryDelay { return }
        startGeneration(force: false)
    }

    private func runMacGeneration(requestForce: Bool, triggerRequest: Bool) async {
        defer {
            generating = false
            activity = nil
            progressLog = []
            thinking = ""
            streamingText = ""
            startedAt = nil
            generationTask = nil
        }
        var activeJobID: String?
        if triggerRequest {
            do {
                guard let initial = try await requestRemoteGeneration(requestForce) else {
                    fail("Newswire server URL is not configured.")
                    return
                }
                if let remote = initial.outlook { adoptOutlook(remote) }
                if let job = initial.job, job.active {
                    activeJobID = job.id
                    applyRemoteJob(job)
                } else if let job = initial.job, job.status == "failed" {
                    fail(job.error ?? "The outlook worker failed.")
                    return
                } else {
                    return
                }
            } catch is CancellationError {
                return
            } catch {
                fail(error.localizedDescription)
                return
            }
        }
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: pollInterval)
                guard let status = try await fetchRemoteStatus() else { continue }
                if let remote = status.outlook { adoptOutlook(remote) }
                if let job = status.job {
                    if job.active {
                        activeJobID = job.id
                        applyRemoteJob(job)
                        continue
                    }
                    if job.status == "failed", activeJobID == nil || job.id == activeJobID {
                        fail(job.error ?? "The outlook worker failed.")
                        return
                    }
                }
                // No active job remains; the Mac finished and persisted the outlook.
                error = nil
                lastFailure = nil
                failureStreak = 0
                return
            } catch is CancellationError {
                return
            } catch {
                // Transient network hiccup while polling; keep waiting until the Mac finishes or app closes.
                continue
            }
        }
    }

    private func recordProgress(_ status: String) {
        let trimmed = status.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if activity != trimmed { activity = trimmed }
        if progressLog.last != trimmed { progressLog.append(trimmed) }
    }

    private func runGeneration() async {
        defer {
            generating = false
            activity = nil
            progressLog = []
            thinking = ""
            streamingText = ""
            startedAt = nil
            chat = nil
            generationTask = nil
        }
        let started = startedAt ?? clock()
        let pulse = await fetchPulse()
        let chat = makeChat()
        chat.customInstructions = Self.format
        self.chat = chat
        let model = await modelName(chat)
        chat.send(Self.prompt(pulse: pulse, now: started), symbol: "", name: "Markets", price: nil)
        do {
            while chat.busy {
                if let status = chat.activity { recordProgress(status) }
                if !chat.thinkingText.isEmpty && chat.thinkingText != thinking {
                    thinking = chat.thinkingText
                }
                if chat.streamingText != streamingText {
                    streamingText = chat.streamingText
                    if !chat.streamingText.isEmpty { recordProgress("Writing the outlook…") }
                }
                try await Task.sleep(for: .milliseconds(150))
            }
        } catch {
            chat.cancel()
            return
        }
        if let message = chat.error {
            fail(message)
            return
        }
        guard let answer = chat.messages.last, !answer.user, let parsed = Self.parse(answer.text) else {
            fail("The outlook came back in an unexpected shape.")
            return
        }
        let session = MarketClock.session(on: started)
        let validUntil = session.flatMap { $0.contains(started) ? $0.end : nil } ?? MarketClock.nextOpen(after: started)
        let outlook = MarketOutlook(headline: parsed.headline, deck: parsed.deck, body: parsed.body, tone: parsed.tone,
                                    symbols: parsed.symbols, sources: answer.sources, provider: answer.provider, model: model,
                                    generatedAt: started, validUntil: validUntil, pulseAsOf: pulse?.asOf)
        self.outlook = outlook
        lastFailure = nil
        failureStreak = 0
        if let data = try? JSONEncoder().encode(outlook) { defaults.set(data, forKey: storageKey) }
    }

    private func fail(_ message: String) {
        error = message
        lastFailure = clock()
        failureStreak += 1
    }

    private static func defaultChat() -> StockChat {
        let chat = StockChat()
        if ChatGPTAccount.shared.ready { chat.backendOverride = .chatGPT }
        return chat
    }

    private static func defaultModel(_ chat: StockChat) async -> String? {
        chat.backend == .chatGPT ? try? await ChatGPTAccount.shared.model() : nil
    }

    private static func defaultAvailable() -> Bool {
        NewswireAPI.validatedURL(FeedStore.shared.serverURL) != nil || AIRouter.isAvailable(.stockChat) || ChatGPTAccount.shared.ready
    }

    private static func defaultPrefersMac() -> Bool {
        NewswireAPI.validatedURL(FeedStore.shared.serverURL) != nil
    }

    private static func defaultFetchRemoteStatus() async throws -> MarketOutlookRemoteStatus? {
        guard let url = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { return nil }
        return try await NewswireAPI(baseURL: url).marketOutlookStatus()
    }

    private static func defaultRequestRemoteGeneration(force: Bool) async throws -> MarketOutlookRemoteStatus? {
        guard let url = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { return nil }
        let model = try? await ChatGPTAccount.shared.model()
        let webSearch = UserDefaults.standard.object(forKey: ChatGPTAccount.webSearchKey) as? Bool ?? true
        let reasoning = AskResearchDepth.current == .deep
        let accessToken = try? await ChatGPTAccount.shared.accessToken()
        return try await NewswireAPI(baseURL: url).requestMarketOutlook(
            force: force,
            model: model,
            webSearch: webSearch,
            reasoning: reasoning,
            portfolioContext: portfolioContext(),
            accessToken: accessToken
        )
    }

    private static func portfolioContext() -> String? {
        var lines: [String] = []
        let held = HomeSymbols.held.filter { !$0.contains(" ") }.prefix(15)
        let watched = HomeSymbols.watched.prefix(15)
        if !held.isEmpty { lines.append(GoalReviewer.context()) }
        if !watched.isEmpty { lines.append("Watchlist: \(watched.joined(separator: ", "))") }
        return lines.isEmpty ? nil : lines.joined(separator: "\n")
    }

    private static func pulse() async -> MarketPulse? {
        guard let url = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { return nil }
        return try? await NewswireAPI(baseURL: url).marketPulse(symbol: "SPY")
    }

    private static let format = """
    You are writing Newswire's market outlook: a short, original analyst story about where US stocks are likely headed over the next few trading days, for the owner's phone home screen. Output exactly two parts and nothing else.
    Part 1 is a fenced block with language outlook holding one JSON object: {"headline":"a news headline under 14 words stating your call","deck":"one or two sentences, under 45 words, with the key numbers behind the call","tone":"bullish" | "bearish" | "mixed","symbols":["SPY","NVDA"]}. symbols lists up to 6 tickers the story discusses, most important first.
    Part 2 is the story in plain markdown, 300 to 550 words. Open with the call and why, in one paragraph. Then use short ## headings such as What's driving it, What to watch, Your positions, and The risk to this view. Include a compact table when comparing several numbers. Name the specific stocks, sectors, rates or commodities you expect to lead or lag and why. End with the levels or events that would change your mind.
    Research before writing: call Newswire data tools for current index, futures, rates, oil and volatility quotes; the economic and earnings calendar for the next few trading days; and recent Newswire stories. Check news on the owner's largest holdings and watchlist names. Use web search for anything recent the tools don't cover.
    Cite every number and claim with the bracketed source number from tool results, or an inline Markdown link for web pages. State each quote's time when it is not live. If a source is stale, partial or missing, say so and lower your confidence rather than guessing. Give probabilities as ranges, never certainties. This is analysis for the owner to weigh, not an instruction to trade; do not add a disclaimer paragraph, the app shows one.
    """

    private static func prompt(pulse: MarketPulse?, now: Date) -> String {
        var lines = ["Write the market outlook for the next few trading days. It is \(now.formatted(.dateTime.weekday(.wide).month().day().hour().minute())) Eastern-time market phase: \(HomePhase.at(now).label)."]
        if let pulse {
            lines.append("NEWSWIRE MARKET PULSE for SPY, computed \(pulse.asOf.formatted(.dateTime.month().day().hour().minute())), horizon \(pulse.horizon ?? "unknown"). This is an uncalibrated research index, one input among many; confirm its prices with tools.")
            if let call = pulse.call { lines.append("Call: \(call.headline) (tone \(call.tone), strength \(call.strength))") }
            if let summary = pulse.summary { lines.append("Summary: \(summary)") }
            for driver in (pulse.drivers ?? []).prefix(8) { lines.append("- Driver (\(driver.effect)): \(driver.title). \(driver.detail)") }
            for item in (pulse.comingUp ?? []).prefix(6) { lines.append("- Coming up \(item.when): \(item.title). \(item.detail)") }
        } else {
            lines.append("DATA GAP: the Newswire market pulse could not be fetched; rely on tools.")
        }
        let held = HomeSymbols.held.filter { !$0.contains(" ") }.prefix(15)
        let watched = HomeSymbols.watched.prefix(15)
        if !held.isEmpty { lines.append("\n" + GoalReviewer.context()) }
        if !watched.isEmpty { lines.append("Watchlist: \(watched.joined(separator: ", "))") }
        if held.isEmpty && watched.isEmpty { lines.append("The owner has no positions or watchlist yet; write for a broad US stock investor.") }
        let headlines = FeedStore.shared.stories.prefix(15).map { "- \($0.title) (\($0.source), \($0.publishedAt.formatted(.dateTime.month().day().hour().minute())))" }
        if !headlines.isEmpty { lines.append("\nLatest Newswire headlines:\n" + headlines.joined(separator: "\n")) }
        return lines.joined(separator: "\n")
    }

    struct Parsed: Equatable {
        var headline: String
        var deck: String
        var tone: String
        var symbols: [String]
        var body: String
    }

    private struct Header: Decodable { var headline: String; var deck: String?; var tone: String?; var symbols: [String]? }

    static func parse(_ text: String) -> Parsed? {
        guard let match = text.firstMatch(of: /```outlook\s*([\s\S]*?)```/),
              let header = try? JSONDecoder().decode(Header.self, from: Data(String(match.1).utf8)) else { return nil }
        let body = text.replacingCharacters(in: match.range, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, !header.headline.isEmpty else { return nil }
        let symbols = (header.symbols ?? []).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased() }.filter { !$0.isEmpty }
        return Parsed(headline: header.headline, deck: header.deck ?? "", tone: header.tone ?? "mixed", symbols: Array(symbols.prefix(6)), body: body)
    }

    struct DraftPreview: Equatable {
        var headline: String?
        var deck: String?
        var body: String
    }

    /// Turns raw streaming text into a readable preview, hiding an incomplete ```outlook JSON block until it closes.
    static func draftPreview(_ text: String) -> DraftPreview {
        if let match = text.firstMatch(of: /```outlook\s*([\s\S]*?)```/) {
            let header = try? JSONDecoder().decode(Header.self, from: Data(String(match.1).utf8))
            let body = text.replacingCharacters(in: match.range, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            return DraftPreview(headline: header?.headline, deck: header?.deck, body: body)
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("```") { return DraftPreview(headline: nil, deck: nil, body: "") }
        return DraftPreview(headline: nil, deck: nil, body: trimmed)
    }

    #if DEBUG
    private func loadGeneratingSample() {
        outlook = nil
        error = nil
        generating = true
        startedAt = clock().addingTimeInterval(-14)
        activity = "Writing the outlook…"
        progressLog = [
            "Reading the market…",
            "Checking SPY, QQQ, VIX and 10Y yields…",
            "Checking economic and earnings calendar…",
            "Searching the web…",
            "Writing the outlook…"
        ]
        thinking = "S&P 500 futures are modestly firmer overnight while VIX sits near 14 and the 10-year yield is steady. Cross-checking Tuesday's PCE consensus and major tech earnings before framing the base case and downside risk."
        streamingText = """
        ```outlook
        {"headline":"[TEST] Stocks lean higher into a light week, with PCE as the swing factor","deck":"[TEST] Futures are up 0.3% and volatility stays muted, though Tuesday's inflation print could test the drift.","tone":"bullish","symbols":["SPY","QQQ","NVDA"]}
        ```
        [TEST] **Expect a modest upward drift over the next few sessions as calmer rates and low volatility support large-cap tech.**

        ## What's driving it

        Overnight index futures are firmer while Treasury yields have steadied after last week's move…
        """
    }

    private func loadSample() {
        let now = Date.now
        outlook = MarketOutlook(
            headline: "[TEST] Stocks set to grind higher into a light holiday week",
            deck: "[TEST] Futures are up 0.3% and the VIX sits near 14, but Tuesday's PCE print can swing the call.",
            body: "[TEST] **Expect a modest upward drift through Wednesday.** [1]\n\n## What's driving it\n\nFutures are firmer overnight [1].\n\n| Input | Level | Change |\n|---|---|---|\n| S&P futures | 6,950 | +0.3% |\n| VIX | 14.1 | −0.4 |\n\n## What to watch\n\n- **PCE** on Tuesday [1].\n\n## The risk to this view\n\nA hot inflation print.",
            tone: "bullish", symbols: ["SPY", "QQQ", "NVDA"],
            sources: [StockSource(title: "Newswire data", url: URL(string: "https://example.com/test")!)],
            provider: "Terra", model: "gpt-6.1-terra", generatedAt: now.addingTimeInterval(-25 * 60),
            validUntil: now.addingTimeInterval(3600), pulseAsOf: now.addingTimeInterval(-30 * 60),
            benchmarkSymbol: "ES=F", benchmarkChangePct: -1.49, benchmarkObservedAt: now.addingTimeInterval(-30 * 60),
            triggerStepPct: 0.5, triggerDownPct: -1.99, triggerUpPct: -0.99,
            triggerReason: "initial", triggerNote: "Re-checks if ES=F falls to -1.99% or rises to -0.99%.")
    }
    #endif
}

struct MarketOutlookRoute: Hashable {}

/// Unified top-of-Today section combining the proactive market call (today & tomorrow) with portfolio signals.
struct MarketOutlookRow: View {
    @State private var store = MarketOutlookStore.shared
    @State private var proactive = ProactiveAgentStore.shared
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                FeedStore.shared.path.append(MarketOutlookRoute())
            } label: {
                Group {
                    if let outlook = store.outlook {
                        TimelineView(.everyMinute) { context in
                            content(outlook, now: context.date)
                        }
                    } else {
                        placeholder
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if let top = proactive.topSignal {
                Divider()
                    .opacity(0.45)
                Button {
                    FeedStore.shared.path.append(ProactiveAgentRoute())
                } label: {
                    proactiveSignalRow(top)
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if DEBUG
        .onAppear {
            if CommandLine.arguments.contains("-openOutlook"), FeedStore.shared.path.isEmpty {
                FeedStore.shared.path.append(MarketOutlookRoute())
            }
        }
        #endif
        .task(id: phase == .active) {
            guard phase == .active else { return }
            Task { await proactive.ensureLoaded() }
            while !Task.isCancelled {
                store.ensure()
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
    }

    private func content(_ outlook: MarketOutlook, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            byline(outlook, now: now)
            Text(outlook.headline)
                .font(.title3.weight(.semibold))
                .foregroundStyle(.primary)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            if !outlook.deck.isEmpty {
                Text(outlook.deck)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)
            }
            status(outlook, now: now)
        }
    }

    private func byline(_ outlook: MarketOutlook, now: Date) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "shield.lefthalf.filled")
                .font(.caption)
                .foregroundStyle(proactive.atRiskThesisCount > 0 ? Color.orange : Color.wireAccent)
                .accessibilityHidden(true)
            Text("Proactive")
                .font(.footnote.weight(.bold))
                .foregroundStyle(.secondary)
            Text("·").foregroundStyle(.tertiary)
            Text(outlook.generatedAt.wireAge)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .monospacedDigit()
            if proactive.atRiskThesisCount > 0 {
                Text("·").foregroundStyle(.tertiary)
                Text("\(proactive.atRiskThesisCount) at risk")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.orange)
                    .monospacedDigit()
            } else if proactive.signalCount > 0 {
                Text("·").foregroundStyle(.tertiary)
                Text("\(proactive.signalCount) \(proactive.signalCount == 1 ? "signal" : "signals")")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            Spacer()
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
        }
    }

    private func proactiveSignalRow(_ top: ProactiveGateItem) -> some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(top.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                let symbols = top.cleanMatchedSymbols.prefix(3).joined(separator: " · ")
                let reason = top.displayReason
                if !symbols.isEmpty || !reason.isEmpty {
                    HStack(spacing: 6) {
                        if !symbols.isEmpty {
                            Text(symbols)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        if !reason.isEmpty {
                            Text(reason)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }

    @ViewBuilder private func status(_ outlook: MarketOutlook, now: Date) -> some View {
        if store.generating {
            Label(store.activity ?? "Updating…", systemImage: "arrow.clockwise").font(.caption).foregroundStyle(.secondary).lineLimit(1)
        } else if let error = store.error {
            Label(Self.friendlyError(error), systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange).lineLimit(1)
        } else if !outlook.current(at: now) {
            Label("Written before \(outlook.validUntil.formatted(date: .omitted, time: .shortened)); updating soon", systemImage: "clock")
                .font(.caption).foregroundStyle(.orange).lineLimit(1)
        }
    }

    private static func friendlyError(_ error: String) -> String {
        if error.contains("(429)") || error.localizedCaseInsensitiveContains("rate limit") {
            return "Update paused (rate limit) · will retry shortly"
        }
        return "Update failed · \(error)"
    }

    private var placeholder: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "shield.lefthalf.filled").font(.caption).foregroundStyle(Color.wireAccent)
                Text("Proactive").font(.footnote.weight(.bold)).foregroundStyle(.secondary)
            }
            if store.generating {
                Text("Writing today's market outlook…").font(.title3.weight(.semibold)).foregroundStyle(.secondary)
                Text(store.activity ?? "Reading the market…").font(.caption).foregroundStyle(.secondary).lineLimit(1)
            } else if let error = store.error {
                Text("Outlook unavailable").font(.title3.weight(.semibold)).foregroundStyle(.secondary)
                Text(Self.friendlyError(error)).font(.caption).foregroundStyle(.orange).lineLimit(2)
            } else if !store.canGenerate {
                Text("Connect your Newswire server in Settings to load the market outlook.").font(.subheadline).foregroundStyle(.secondary)
            } else {
                Text("Writing today's market outlook…").font(.title3.weight(.semibold)).foregroundStyle(.secondary)
            }
        }
    }
}

private struct OutlookQuotePills: View {
    let symbols: [String]
    @State private var quotes: [String: Quote] = [:]

    var body: some View {
        StoryQuoteStats(symbols: symbols, quotes: quotes)
            .onReceive(QuoteStore.shared.updates) { keys in
                guard !keys.isDisjoint(with: symbols) else { return }
                let next = QuoteStore.shared.peekQuotes(symbols)
                if next != quotes { quotes = next }
            }
            .task(id: symbols) {
                quotes = QuoteStore.shared.peekQuotes(symbols)
                QuoteStore.shared.want(symbols)
            }
    }
}

/// The full outlook, laid out like a story.
struct MarketOutlookDetail: View {
    @State private var store = MarketOutlookStore.shared
    @Environment(\.openURL) private var openURL
    @Environment(\.feedStore) private var feedStore

    var body: some View {
        ScrollView {
            if let outlook = store.outlook {
                article(outlook)
            } else if store.generating || (store.error == nil && store.canGenerate) {
                generatingView
            } else if let error = store.error {
                ContentUnavailableView {
                    Label("Outlook unavailable", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try Again", systemImage: "arrow.clockwise") {
                        store.startGeneration()
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding(.top, 80)
            } else {
                ContentUnavailableView("Sign in to ChatGPT",
                                       systemImage: "chart.line.uptrend.xyaxis",
                                       description: Text("Sign in to ChatGPT in Settings to generate a daily market outlook."))
                    .padding(.top, 80)
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .navigationTitle("Outlook")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { store.ensure() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    store.startGeneration()
                } label: {
                    if store.generating { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                }
                .disabled(store.generating)
                .accessibilityLabel("Rewrite outlook")
            }
        }
        .asksAbout(AskContext(screen: store.outlook.map { "The Newswire market outlook \"\($0.headline)\", written \($0.generatedAt.formatted(.dateTime.month().day().hour().minute())). \($0.body.prefix(1500))" } ?? "The Newswire market outlook, currently being written."))
    }

    private var generatingView: some View {
        let preview = MarketOutlookStore.draftPreview(store.streamingText)
        return VStack(alignment: .leading, spacing: 16) {
            TimelineView(.periodic(from: store.startedAt ?? .now, by: 1)) { context in
                let elapsed = max(0, Int(context.date.timeIntervalSince(store.startedAt ?? context.date)))
                HStack(spacing: 6) {
                    Image(systemName: "chart.line.uptrend.xyaxis").foregroundStyle(Color.wireAccent)
                    Text("Outlook").fontWeight(.bold)
                    Text("·").foregroundStyle(.tertiary)
                    Text("In progress")
                    if store.startedAt != nil {
                        Text("·").foregroundStyle(.tertiary)
                        Text("\(elapsed)s").monospacedDigit()
                    }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
            Text("Writing the market outlook")
                .font(.title2.weight(.bold))
                .fixedSize(horizontal: false, vertical: true)
            progressCard
            if !store.thinking.isEmpty {
                thinkingCard
            }
            if preview.headline != nil || !preview.body.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 10) {
                    if let headline = preview.headline, !headline.isEmpty {
                        Text(headline).font(.title3.weight(.bold)).fixedSize(horizontal: false, vertical: true)
                    }
                    if let deck = preview.deck, !deck.isEmpty {
                        Text(deck).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    if !preview.body.isEmpty {
                        MarkdownText(preview.body, sources: [], keepsOrder: true)
                    }
                }
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.easeOut(duration: 0.2), value: store.progressLog)
        .animation(.easeOut(duration: 0.2), value: store.thinking.isEmpty)
    }

    private var progressCard: some View {
        let steps = store.progressLog.isEmpty ? [store.activity ?? "Reading the market…"] : store.progressLog
        return VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                let isCurrent = index == steps.count - 1
                HStack(alignment: .center, spacing: 10) {
                    if isCurrent {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 16, height: 16)
                    } else {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .frame(width: 16, height: 16)
                    }
                    Text(step)
                        .font(.subheadline.weight(isCurrent ? .medium : .regular))
                        .foregroundStyle(isCurrent ? .primary : .secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var thinkingCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Thinking", systemImage: "text.magnifyingglass")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Text(store.thinking)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func article(_ outlook: MarketOutlook) -> some View {
        TimelineView(.everyMinute) { context in
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 6) {
                    Text("Outlook").font(.footnote.weight(.bold))
                    Text("·").foregroundStyle(.tertiary)
                    Text(outlook.byline).font(.footnote)
                }
                .foregroundStyle(.secondary)
                Text(outlook.headline).font(.title.weight(.bold)).fixedSize(horizontal: false, vertical: true)
                if !outlook.deck.isEmpty { Text(outlook.deck).font(.title3).foregroundStyle(.secondary) }
                provenance(outlook, now: context.date)
                if store.generating {
                    progressCard
                    if !store.thinking.isEmpty { thinkingCard }
                }
                if !outlook.symbols.isEmpty { OutlookQuotePills(symbols: outlook.symbols) }
                Divider()
                MarkdownText(outlook.body, sources: outlook.sources, keepsOrder: true)
                    .environment(\.openURL, OpenURLAction { open($0, sources: outlook.sources) })
                if !outlook.sources.isEmpty { sources(outlook.sources) }
                Button {
                    FeedStore.shared.path.append(ProactiveAgentRoute())
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "shield.lefthalf.filled")
                            .foregroundStyle(ProactiveAgentStore.shared.atRiskThesisCount > 0 ? Color.orange : Color.wireAccent)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Portfolio Signals & Theses")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                            Text(ProactiveAgentStore.shared.compactSummary)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(12)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                Text("Written by AI from Newswire data, stories and web sources. It can be wrong; it is not investment advice.")
                    .font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func provenance(_ outlook: MarketOutlook, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Written \(outlook.generatedAt.formatted(.dateTime.weekday(.abbreviated).hour().minute())) · covers until \(outlook.validUntil.formatted(.dateTime.weekday(.abbreviated).hour().minute()))")
                .foregroundStyle(.secondary)
            if let trigger = outlook.triggerNote ?? outlook.triggerBandLabel {
                Label(trigger, systemImage: "waveform.path.ecg").foregroundStyle(.secondary)
            }
            if store.generating {
                Label(store.activity ?? "Updating…", systemImage: "arrow.clockwise").foregroundStyle(.secondary)
            } else if let error = store.error {
                Label("Latest update failed: \(error)", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            } else if !outlook.current(at: now) {
                Label("No longer current; a new outlook is on the way.", systemImage: "clock").foregroundStyle(.orange)
            }
        }
        .font(.caption)
    }

    private func sources(_ sources: [StockSource]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Sources").font(.subheadline.weight(.semibold))
            ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                Button {
                    _ = open(source.url, sources: sources)
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(index + 1)").font(.caption.weight(.bold)).monospacedDigit().foregroundStyle(.tint)
                        Text(source.title).font(.subheadline).foregroundStyle(.primary).multilineTextAlignment(.leading)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.top, 8)
    }

    private func open(_ url: URL, sources: [StockSource]) -> OpenURLAction.Result {
        if let source = sources.first(where: { $0.url == url }), let id = source.story,
           let story = feedStore?.story(id: id) ?? FeedStore.shared.story(id: id) {
            FeedStore.shared.path.append(story)
            return .handled
        }
        openURL(url)
        return .handled
    }
}
