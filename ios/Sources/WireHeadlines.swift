import Combine
import Foundation
import UIKit

/// Instant deterministic cleaning and compact formatting for Bloomberg-style wire rows.
nonisolated enum WireHeadline {
    private static let trailingPublishers: [String] = [
        "Reuters", "Bloomberg", "Bloomberg News", "WSJ", "The Wall Street Journal", "Wall Street Journal",
        "Financial Times", "FT", "CNBC", "MarketWatch", "Yahoo Finance", "Seeking Alpha", "Barron's",
        "The New York Times", "New York Times", "Associated Press", "AP News", "AP", "Axios", "Politico",
        "The Information", "TechCrunch", "The Verge", "Investing.com", "Benzinga", "Motley Fool",
        "The Motley Fool", "Investor's Business Daily", "TipRanks", "Zacks", "Forbes", "Business Insider",
        "Quartz", "Fortune", "CNN", "BBC", "BBC News", "Guardian", "The Guardian", "Fox Business", "PR Newswire",
        "GlobeNewswire", "Business Wire",
    ]

    private static let prefixPatterns: [NSRegularExpression] = [
        #"^(?:UPDATE\s+\d+|WRAPUP\s+\d+|CORRECTED|REFILE|RPT|BRIEF|EXCLUSIVE|BREAKING|ALERT|FLASH|WATCH|LISTEN|LIVE(?:\s+UPDATES?)?|OPINION|ANALYSIS)\s*[-–—:]\s*"#,
        #"^(?:Stock\s+[Mm]arket\s+[Nn]ews\s+[Tt]oday|Market\s+[Ww]rap|Morning\s+[Bb]rief|Daily\s+[Bb]riefing)\s*[-–—:]\s*"#,
        #"^(?:Here(?:'|’)?s\s+[Ww]hy\s+|This\s+[Ii]s\s+[Ww]hy\s+)"#,
    ].compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }

    private static let exchangeTagRegex = try? NSRegularExpression(
        pattern: #"\s*\((?:NASDAQ|NYSE|AMEX|NYSEAMERICAN|OTCMKTS|OTC|TSX|LSE|EPA|ETR|TYO|HKG)\s*:\s*([A-Z]{1,5}(?:\.[A-Z])?)\)"#,
        options: [.caseInsensitive]
    )

    private static let trailingFluffRegex = try? NSRegularExpression(
        pattern: #"\s*(?:[-–—|]\s*(?:What\s+Investors\s+Need\s+to\s+Know|What\s+You\s+Need\s+to\s+Know|What\s+to\s+Know|Here(?:'|’)?s\s+What\s+to\s+Know|Live\s+Updates))$ "#.trimmingCharacters(in: .whitespaces),
        options: [.caseInsensitive]
    )

    /// Cleans publisher suffixes, wire codes, and SEO fluff synchronously for zero-latency display.
    static func clean(_ title: String, source: String = "") -> String {
        var text = title
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        // Strip trailing " - Source" or " | Source" matching either the story's source or a known wire publisher.
        let candidates = (source.isEmpty ? [] : [source]) + trailingPublishers
        for separator in [" - ", " — ", " – ", " | "] where text.contains(separator) {
            for publisher in candidates where !publisher.isEmpty {
                let suffix = separator + publisher
                if text.count > suffix.count + 12,
                   text.range(of: suffix, options: [.caseInsensitive, .anchored, .backwards]) != nil {
                    text = String(text.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    break
                }
            }
        }

        // Strip wire prefixes like "UPDATE 1-", "BRIEF-", "Here's why ".
        for regex in prefixPatterns {
            let range = NSRange(text.startIndex..., in: text)
            let stripped = regex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
            if stripped.count >= 16 { text = stripped.trimmingCharacters(in: .whitespacesAndNewlines) }
        }

        // Strip "(NASDAQ: NVDA)" -> "" when the company name is already right beside it, keeping headlines tight.
        if let exchangeTagRegex {
            let range = NSRange(text.startIndex..., in: text)
            text = exchangeTagRegex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
        }

        // Strip trailing clickbait clauses like "— What Investors Need to Know".
        if let trailingFluffRegex {
            let range = NSRange(text.startIndex..., in: text)
            let stripped = trailingFluffRegex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
            if stripped.count >= 16 { text = stripped.trimmingCharacters(in: .whitespacesAndNewlines) }
        }

        // Collapse whitespace and trim stray trailing punctuation.
        text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if text.hasSuffix(".") && !text.hasSuffix("...") && !text.hasSuffix("Inc.") && !text.hasSuffix("U.S.") {
            text.removeLast()
        }

        // Ensure first letter is capitalized if stripping a prefix left a lowercase start (without mangling tickers or handles).
        if let first = text.first, first.isLowercase, !text.hasPrefix("iPhone"), !text.hasPrefix("iPad"), !text.hasPrefix("eBay") {
            text = first.uppercased() + text.dropFirst()
        }
        return text.isEmpty ? title : text
    }

    static func clean(_ story: Story) -> String {
        clean(story.title, source: story.source)
    }

    /// Compact source labels so the wire metadata line stays clean on narrow phone screens.
    static func shortSource(_ source: String) -> String {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed.lowercased() {
        case "the wall street journal", "wall street journal": return "WSJ"
        case "financial times": return "FT"
        case "yahoo finance": return "Yahoo"
        case "the new york times", "new york times": return "NYT"
        case "bloomberg news", "bloomberg markets": return "Bloomberg"
        case "associated press", "ap news": return "AP"
        case "the motley fool", "motley fool": return "Motley Fool"
        case "investor's business daily": return "IBD"
        case "business insider": return "BI"
        case "pr newswire": return "PRN"
        case "globenewswire": return "GNW"
        case "business wire": return "BW"
        case "the guardian": return "Guardian"
        case "the information": return "The Info"
        case "marketwatch": return "MarketWatch"
        case "seeking alpha": return "Seeking Alpha"
        case "federal reserve": return "Fed"
        case "bureau of economic analysis": return "BEA"
        case "european central bank": return "ECB"
        default: return trimmed
        }
    }

    /// Fixed-width 24-hour clock time (e.g. "15:08") like a Bloomberg terminal tape.
    private static let clockFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    static func clockTime(_ date: Date) -> String {
        clockFormatter.string(from: date)
    }

    /// Short date label for wire rows shown outside day-grouped sections (e.g. search results).
    static func shortDay(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        if calendar.isDate(date, equalTo: now, toGranularity: .year) {
            return date.formatted(.dateTime.month(.abbreviated).day())
        }
        return date.formatted(.dateTime.month(.abbreviated).day().year())
    }

    /// Stable title fingerprint so cached rewrites invalidate if a story title ever changes.
    static func fingerprint(_ story: Story) -> String {
        "\(story.id)|\(story.title.count)|\(story.title.prefix(24))"
    }

    /// Validates an AI-rewritten wire headline before storing or displaying it.
    static func validated(_ raw: String) -> String? {
        var text = raw
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        while text.hasPrefix("\"") && text.hasSuffix("\"") && text.count >= 2 {
            text = String(text.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if text.hasPrefix("- ") || text.hasPrefix("• ") || text.hasPrefix("* ") {
            text = String(text.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        text = text.replacingOccurrences(of: "**", with: "")
        text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if text.hasSuffix(".") && !text.hasSuffix("...") && !text.hasSuffix("U.S.") {
            text.removeLast()
        }
        guard text.count >= 12, text.count <= 115 else { return nil }
        let lower = text.lowercased()
        let refusals = ["i cannot", "cannot rewrite", "no summary", "not provided", "unable to", "as an ai", "headline:"]
        if refusals.contains(where: { lower.contains($0) }) { return nil }
        return text
    }
}

/// Rewrites verbose or clickbaity publisher headlines into crisp Bloomberg-style wire flashes in fast batches.
/// Uses the shared `AIRouter` and caches results on disk for 7 days so reopening the app is instantaneous.
@Observable final class WireHeadlineRewriter {
    static let shared = WireHeadlineRewriter()

    @ObservationIgnored private let cleaned: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 512
        return cache
    }()
    @ObservationIgnored private var headlines: [String: String] = [:]
    @ObservationIgnored private var stamps: [String: Date] = [:]
    @ObservationIgnored private var rowUpdates: [String: PassthroughSubject<Void, Never>] = [:]
    @ObservationIgnored private var pendingNotifications: Set<String> = []
    @ObservationIgnored private var attempted: Set<String> = []
    @ObservationIgnored private var queue: [Story] = []
    @ObservationIgnored private var running = false
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?

    private nonisolated static let retention: TimeInterval = 7 * 24 * 3600
    private static let batchSize = 14

    private nonisolated struct Cache: Codable, Sendable {
        var headlines: [String: String]
        var stamps: [String: Date]
    }

    private init() {}

    nonisolated private static var cacheURL: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "newswire-wire-headlines-v1.json")
    }

    func load() async {
        if let loading { return await loading.value }
        let task = Task { apply(await Self.read()) }
        loading = task
        await task.value
    }

    /// Reads the cache on the calling thread, for a launch that draws cached rows in its first frame.
    func loadNow() {
        guard loading == nil else { return }
        apply(Self.readFile())
        loading = Task {}
    }

    private func apply(_ saved: Cache?) {
        guard let saved else { return }
        var loadedKeys: [String] = []
        for (key, value) in saved.headlines where headlines[key] == nil {
            headlines[key] = value
            loadedKeys.append(key)
        }
        for (key, value) in saved.stamps where stamps[key] == nil { stamps[key] = value }
        for key in loadedKeys { rowUpdates[key]?.send() }
    }

    @concurrent nonisolated private static func read() async -> Cache? { readFile() }

    nonisolated private static func readFile() -> Cache? {
        guard let data = try? Data(contentsOf: cacheURL),
              var cache = try? JSONDecoder().decode(Cache.self, from: data) else { return nil }
        let now = Date.now
        let expired = Set(cache.stamps.filter { now.timeIntervalSince($0.value) > retention }.keys)
        for key in expired {
            cache.headlines[key] = nil
            cache.stamps[key] = nil
        }
        return cache
    }

    @concurrent nonisolated private static func write(_ cache: Cache) async {
        try? JSONEncoder().encode(cache).write(to: cacheURL, options: .atomic)
    }

    /// One subject per story fingerprint so a finished batch only refreshes the rows whose headline changed.
    func updates(for story: Story) -> PassthroughSubject<Void, Never> {
        let key = WireHeadline.fingerprint(story)
        if let subject = rowUpdates[key] { return subject }
        let subject = PassthroughSubject<Void, Never>()
        rowUpdates[key] = subject
        return subject
    }

    /// Returns the cached AI wire flash if available, otherwise the instant locally cleaned headline.
    func headline(for story: Story) -> String {
        let key = WireHeadline.fingerprint(story)
        if let rewritten = headlines[key] { return rewritten }
        // List can construct the same row many times during a transition. Keep local text separate from rewrites.
        let input = "\(story.source)\u{0}\(story.title)" as NSString
        if let cached = cleaned.object(forKey: input) { return cached as String }
        let text = WireHeadline.clean(story)
        cleaned.setObject(text as NSString, forKey: input)
        return text
    }

    /// Returns true if a concise AI wire rewrite is already cached for this story.
    func hasRewrite(for story: Story) -> Bool {
        headlines[WireHeadline.fingerprint(story)] != nil
    }

    /// Flushes row updates that arrived while the user was actively scrolling.
    func flushUpdates() {
        guard !pendingNotifications.isEmpty, !Summarizer.shared.scrolling else { return }
        let keys = pendingNotifications
        pendingNotifications.removeAll()
        for key in keys { rowUpdates[key]?.send() }
    }

    /// Enqueues stories (in priority order, e.g. Top Today first then visible Wire) for batched wire rewriting.
    func enqueue(_ stories: [Story], limit: Int = 35) {
        guard AIRouter.isAvailable(.articleSummaries) else { return }
        var added = false
        for story in stories.prefix(limit) {
            guard needsRewrite(story) else { continue }
            let key = WireHeadline.fingerprint(story)
            if !queue.contains(where: { WireHeadline.fingerprint($0) == key }) {
                queue.append(story)
                added = true
            }
        }
        guard added || !queue.isEmpty, !running else { return }
        running = true
        Task { await drain() }
    }

    /// Rewrites a batch immediately and flushes disk cache (used during background refresh).
    func prepare(_ stories: [Story], limit: Int = 28) async {
        await load()
        guard AIRouter.isAvailable(.articleSummaries) else { return }
        let targets = stories.prefix(limit).filter(needsRewrite)
        guard !targets.isEmpty else { return }
        for start in stride(from: 0, to: targets.count, by: Self.batchSize) {
            guard !Task.isCancelled else { break }
            let slice = Array(targets[start..<min(start + Self.batchSize, targets.count)])
            await rewriteBatch(slice)
        }
        await flush()
    }

    private func needsRewrite(_ story: Story) -> Bool {
        let key = WireHeadline.fingerprint(story)
        guard headlines[key] == nil, !attempted.contains(key) else { return false }
        // Keep short, already-crisp headlines untouched unless they look like vague clickbait ("Why X stock...").
        let cleaned = WireHeadline.clean(story)
        let words = cleaned.split(whereSeparator: \.isWhitespace).count
        let lower = cleaned.lowercased()
        let vague = lower.hasPrefix("why ") || lower.contains("what investors") || lower.contains("what to know")
            || lower.contains("is falling") || lower.contains("is rising") || lower.contains("is tumbling")
            || lower.contains("is surging") || lower.contains("is plunging") || lower.contains("shares tumble")
            || lower.contains("shares surge") || lower.contains("stock drops") || lower.contains("stock jumps")
        if words <= 8 && cleaned.count <= 56 && !vague && !story.isTweet { return false }
        return true
    }

    private func drain() async {
        await load()
        while !queue.isEmpty {
            let batch = Array(queue.prefix(Self.batchSize)).filter(needsRewrite)
            queue.removeFirst(min(Self.batchSize, queue.count))
            guard !batch.isEmpty else { continue }
            await rewriteBatch(batch)
        }
        running = false
    }

    private func rewriteBatch(_ batch: [Story]) async {
        let keys = batch.map(WireHeadline.fingerprint)
        attempted.formUnion(keys)

        let payload: [[String: Any]] = batch.enumerated().map { index, story in
            var entry: [String: Any] = [
                "id": String(index),
                "title": WireHeadline.clean(story),
            ]
            let tickers = Array(Set(story.tickers + story.textSymbols).prefix(3)).sorted()
            if !tickers.isEmpty { entry["tickers"] = tickers }
            let teaser = story.feedSummary ?? Summarizer.shared.summaries[story.url.absoluteString]
            if let teaser, !teaser.isEmpty {
                entry["context"] = String(teaser.prefix(240))
            }
            return entry
        }

        guard let jsonData = try? JSONSerialization.data(withJSONObject: payload),
              let prompt = String(data: jsonData, encoding: .utf8) else { return }

        let instructions = """
        You rewrite financial news headlines into Bloomberg Terminal wire flashes so a reader can scan 15 headlines in 5 seconds and immediately see what happened and why it moves the market.
        Return ONLY a valid JSON object mapping each item's string "id" to its rewritten headline string. No markdown fences, no commentary.
        Rules:
        - 5 to 12 words max (aim for 38–72 characters). Sentence case (never ALL CAPS). No trailing period.
        - Lead with the primary ticker (e.g. SMCI, NVDA, AAPL, BA) or entity (Fed, ECB, US, DOJ, OPEC) when explicitly present in the item.
        - State the concrete catalyst directly, e.g.:
          "SMCI employee investigated for chip smuggling"
          "BA pauses 737 MAX deliveries over wiring defect"
          "Fed holds rates at 4.25%; signals two cuts"
        - Strip publisher fluff ("Shares tumble after report says", "Here's why X stock is falling", "What investors need to know", "as investors weigh").
        - If the headline is vague/clickbaity ("Why SMCI stock dropped"), pull the specific catalyst from "context".
        - STRICT GROUNDING: Use ONLY facts explicitly in the item's title, tickers, or context. Never invent numbers, tickers, causes, or outcomes.
        """

        guard let response = try? await AIRouter.generate(
            .articleSummaries,
            instructions: instructions,
            prompt: prompt,
            temperature: 0.15,
            maxTokens: max(320, batch.count * 32)
        ) else {
            // Allow retry later if the network or backend failed transiently.
            attempted.subtract(keys)
            return
        }

        guard let parsed = Self.parseJSONMap(response) else { return }

        let now = Date.now
        var updatedKeys: [String] = []
        for (index, story) in batch.enumerated() {
            guard let raw = parsed[String(index)], let clean = WireHeadline.validated(raw) else { continue }
            let key = WireHeadline.fingerprint(story)
            headlines[key] = clean
            stamps[key] = now
            updatedKeys.append(key)
        }
        guard !updatedKeys.isEmpty else { return }

        if Summarizer.shared.scrolling {
            pendingNotifications.formUnion(updatedKeys)
        } else {
            for key in updatedKeys { rowUpdates[key]?.send() }
        }
        scheduleSave()
    }

    private static func parseJSONMap(_ raw: String) -> [String: String]? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("```") {
            if let newline = text.firstIndex(of: "\n") { text = String(text[text.index(after: newline)...]) }
            if text.hasSuffix("```") { text = String(text.dropLast(3)) }
            text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}") {
            text = String(text[start...end])
        }
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        var map: [String: String] = [:]
        for (key, value) in object {
            if let string = value as? String { map[key] = string }
        }
        return map.isEmpty ? nil : map
    }

    private func scheduleSave() {
        guard saving == nil else { return }
        saving = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            saving = nil
            await Self.write(Cache(headlines: headlines, stamps: stamps))
        }
    }

    func flush() async {
        saving?.cancel()
        saving = nil
        await Self.write(Cache(headlines: headlines, stamps: stamps))
    }

    #if DEBUG
    func seedPreview(_ entries: [(Story, String)]) {
        let now = Date.now
        for (story, wire) in entries {
            let key = WireHeadline.fingerprint(story)
            headlines[key] = wire
            stamps[key] = now
            rowUpdates[key]?.send()
        }
    }
    #endif
}
