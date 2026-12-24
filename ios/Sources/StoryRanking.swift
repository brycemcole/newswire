import Foundation

nonisolated enum StoryRanking {
    private static let primarySources: Set<String> = [
        "reuters", "bloomberg", "bloomberg news", "bloomberg markets",
        "wall street journal", "the wall street journal", "wsj",
        "financial times", "ft", "associated press", "ap news", "ap",
        "cnbc", "marketwatch", "new york times", "the new york times", "nyt",
        "semafor", "axios", "federal reserve", "bureau of economic analysis",
        "european central bank", "sec", "eia",
    ]

    private static let lowSignalSources: Set<String> = [
        "seeking alpha", "motley fool", "the motley fool", "benzinga",
        "tipranks", "zacks", "investorplace", "simply wall st",
        "pr newswire", "globenewswire", "business wire",
    ]

    static func isPrimarySource(_ source: String) -> Bool {
        primarySources.contains(normalized(source))
    }

    static func isLowSignalSource(_ source: String) -> Bool {
        lowSignalSources.contains(normalized(source))
    }

    private static func sourceMultiplier(_ source: String, personal: Bool) -> Double {
        let name = normalized(source)
        if primarySources.contains(name) { return 1.25 }
        if lowSignalSources.contains(name) { return personal ? 0.75 : 0.4 }
        if name.hasPrefix("yahoo") { return personal ? 0.9 : 0.65 }
        return 1.0
    }

    private static let stopwords: Set<String> = [
        "that", "this", "with", "from", "after", "over", "into", "amid", "about", "their", "they", "will", "would", "could",
        "says", "said", "than", "more", "have", "been", "what", "when", "where", "which", "while", "report", "reports", "news",
    ]

    /// Ranking compares every pair of titles, so the feed calls this variant to keep it off the main thread.
    @concurrent static func ranked(_ stories: [Story], symbols: Set<String>, holdings: Set<String> = [], companyNames: [String: String] = [:]) async -> [Story] {
        rank(stories, seen: [], symbols: symbols, holdings: holdings, companyNames: companyNames, dropsFiller: true)
    }

    static func rank(_ stories: [Story], seen: Set<String>, symbols: Set<String>, holdings: Set<String> = [], companyNames: [String: String] = [:], dropsFiller: Bool = false, now: Date = .now) -> [Story] {
        guard stories.count > 1 else { return stories }
        let holdings = Set(holdings.map { $0.uppercased() })
        let interests = Set(symbols.map { $0.uppercased() }).union(holdings)
        let names = companyNames.compactMap { symbol, name -> (String, String)? in
            guard interests.contains(symbol.uppercased()) else { return nil }
            let name = normalized(TickerNews.core(name, symbol: symbol))
            return name.count >= 4 ? (symbol.uppercased(), " \(name) ") : nil
        }
        let stories = dropsFiller ? stories.filter { story in
            guard isRoutine(story) else { return true }
            let text = "\(story.title)\n\(story.summary)"
            let searchable = " \(normalized(text)) "
            let tickers = Set((story.tickers + story.textSymbols).map { $0.uppercased() })
            return !tickers.isDisjoint(with: interests) || names.contains { searchable.contains($0.1) }
        } : stories
        let words = stories.map(keywords)
        var cluster = Array(stories.indices)
        func root(_ index: Int) -> Int {
            var index = index
            while cluster[index] != index { index = cluster[index] }
            return index
        }
        for a in stories.indices where words[a].count >= 3 {
            let countA = words[a].count
            for b in stories.indices where b > a && words[b].count >= 3 {
                let shared = words[a].intersection(words[b]).count
                guard shared >= 3 else { continue }
                let union = countA + words[b].count - shared
                if Double(shared) / Double(union) >= 0.3 { cluster[root(b)] = root(a) }
            }
        }
        let groups = Dictionary(grouping: stories.indices, by: root)
        var shielded = [Bool](repeating: false, count: stories.count)
        var base: [Double] = stories.indices.map { index in
            let story = stories[index]
            let hours = max(now.timeIntervalSince(story.publishedAt), 0) / 3600
            let freshness = pow(0.5, hours / 8)
            let text = "\(story.title)\n\(story.summary)"
            var tickers = Set((story.tickers + story.textSymbols).map { $0.uppercased() })
            let searchable = " \(normalized(text)) "
            for (symbol, name) in names where searchable.contains(name) { tickers.insert(symbol) }
            let held = !tickers.isDisjoint(with: holdings)
            let watched = !tickers.isDisjoint(with: interests)
            let routine = isRoutine(story)
            let lowSignal = isLowSignalSource(story.source)
            let lowImpact = story.tags.contains("low-market-impact")
            let priority = routine ? 0.0 : story.priority == "breaking" ? 9.0 : story.priority == "urgent" ? 5.0 : 0
            let corroborated = !routine && story.tags.contains("corroborated-velocity") ? 2.5 : 0
            let systemic = !lowSignal && story.tags.contains("systemic-event") ? 2.2 : 0
            let marketMover = !routine && !lowSignal && story.tags.contains("us-market-movers") ? 1.2 : 0
            let marketMoving = !routine && !lowSignal && story.tags.contains("market-moving") ? 1.5 : 0
            let material = !routine && !lowSignal && story.tags.contains("material-company-event") ? 0.6 : 0
            shielded[index] = watched || (!lowImpact && (priority > 0 || systemic > 0 || corroborated > 0))
            let personal = held ? 2.5 : watched ? 1.5 : 0
            let relevance = routine ? (held ? 0.8 : watched ? 0.5 : 0.15) : (lowImpact && !watched ? 0.45 : 1.0)
            let sourceWeight = sourceMultiplier(story.source, personal: held || watched)
            let impact = max(priority, max(corroborated, systemic)) + marketMover + marketMoving + material
            return freshness * (1 + impact + personal) * relevance * sourceWeight
        }
        for members in groups.values where members.count > 1 {
            let sources = Set(members.map { normalized(stories[$0].source) }.filter { !$0.isEmpty }).count
            let boost = 1 + min(Double(max(0, sources - 1)) * 0.3, 0.9)
            let lead = members.max { base[$0] < base[$1] }!
            for index in members { base[index] *= index == lead ? boost : 0.55 }
        }
        // One publisher's burst (Seeking Alpha posts dozens of guidance items an hour in earnings season) must not fill the feed.
        // Each further story from a source counts less unless it concerns a holding or watched symbol or is breaking or systemic.
        var perSource: [String: Int] = [:]
        for index in stories.indices.sorted(by: { base[$0] > base[$1] }) where !shielded[index] {
            let source = normalized(stories[index].source)
            guard !source.isEmpty else { continue }
            let rank = perSource[source, default: 0]
            perSource[source] = rank + 1
            base[index] /= 1 + 0.35 * Double(rank)
        }
        for index in stories.indices where seen.contains(stories[index].id) { base[index] *= 0.3 }
        return stories.indices.sorted {
            if base[$0] != base[$1] { return base[$0] > base[$1] }
            if stories[$0].publishedAt != stories[$1].publishedAt { return stories[$0].publishedAt > stories[$1].publishedAt }
            return stories[$0].id < stories[$1].id
        }
            .map { stories[$0] }
    }

    private static func normalized(_ text: String) -> String {
        text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
    }

    private static let payoutChangePattern = try! NSRegularExpression(
        pattern: #"\b(cuts?|cutting|suspend\w*|slash\w*|halt\w*|scrap\w*|eliminat\w*|rais\w*|hik\w*|increas\w*|reduc\w*|special)\b"#,
        options: [.caseInsensitive]
    )
    private static let routineHeadlinePattern = try! NSRegularExpression(
        pattern: #"\b(declares? .{0,60}dividend|ex.dividend|dividend reminder|dividend picks|dividend stocks|what(?:'s| is) next for .{0,50}stock|stocks? to buy|should you buy)\b"#,
        options: [.caseInsensitive]
    )

    static func isRoutine(_ story: Story) -> Bool {
        if story.tags.contains("systemic-event") || story.tags.contains("material-company-event") { return false }
        if story.tags.contains("routine-company-update") || story.tags.contains("feature") { return true }
        let title = story.title
        let range = NSRange(title.startIndex..., in: title)
        // Older headlines predate significance tags. A payout change must not be treated as a routine declaration.
        if payoutChangePattern.firstMatch(in: title, range: range) != nil { return false }
        if title.range(of: #"\b(top \d+|\d+ (things|stories|links)|(daily|weekly|morning|evening|market|news|ai) (digest|round-?up|recap|wrap|briefing|newsletter)|round-?ups?|digest|week in review|what you missed)\b"#, options: [.regularExpression, .caseInsensitive]) != nil { return true }
        return routineHeadlinePattern.firstMatch(in: title, range: range) != nil
    }

    private static func keywords(_ story: Story) -> Set<String> {
        Set(story.title.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
            .filter { $0.count >= 4 && !stopwords.contains($0) })
    }

    struct WireDayGroup: Identifiable, Sendable {
        let id: String
        let label: String
        let isToday: Bool
        let stories: [Story]
    }

    struct WirePartition: Sendable {
        let top: [Story]
        let wire: [Story]
        let days: [WireDayGroup]
    }

    /// Off-main-thread wrapper that partitions stories and computes which story IDs match the user's tracked symbols.
    @concurrent static func partitioned(
        _ ranked: [Story],
        topLimit: Int = 5,
        holdings: Set<String>,
        symbols: Set<String>,
        now: Date = .now
    ) async -> (partition: WirePartition, yourStoryIDs: Set<String>) {
        let result = partition(ranked, topLimit: topLimit, holdings: holdings, symbols: symbols, now: now)
        let tracked = Set(symbols.map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased() })
        var yours = Set<String>()
        if !tracked.isEmpty {
            for story in ranked {
                let text = "\(story.title)\n\(story.summary)"
                if story.tickers.contains(where: { tracked.contains($0.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased()) })
                    || TickerScanner.symbols(in: text).contains(where: { tracked.contains($0.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased()) }) {
                    yours.insert(story.id)
                }
            }
        }
        return (result, yours)
    }

    /// Splits a ranked feed into today's genuinely high-impact stories (pinned at top like Bloomberg TOP)
    /// and the remaining chronological live wire grouped by day.
    /// Stories must clear an importance bar to appear in Top Today rather than padding to 5 with routine wire items.
    static func partition(
        _ ranked: [Story],
        topLimit: Int = 5,
        holdings: Set<String> = [],
        symbols: Set<String> = [],
        now: Date = .now,
        calendar: Calendar = .current
    ) -> WirePartition {
        guard !ranked.isEmpty else { return WirePartition(top: [], wire: [], days: []) }
        let heldSet = Set(holdings.map { $0.uppercased() })
        let interestSet = Set(symbols.map { $0.uppercased() }).union(heldSet)

        func storyTickers(_ story: Story) -> Set<String> {
            let text = "\(story.title)\n\(story.summary)"
            return Set((story.tickers + TickerScanner.symbols(in: text)).map { $0.uppercased() })
        }

        func topScore(_ story: Story) -> Double? {
            guard !isRoutine(story) else { return nil }
            let primary = isPrimarySource(story.source)
            let lowSignal = isLowSignalSource(story.source)
            let tickers = storyTickers(story)
            let held = !tickers.isDisjoint(with: heldSet)
            let watched = !tickers.isDisjoint(with: interestSet)
            let isBreaking = story.priority == "breaking"
            let isUrgent = story.priority == "urgent"
            let isCorroborated = story.tags.contains("corroborated-velocity")
            let isSystemic = story.tags.contains("systemic-event")
            let isMarketMover = story.tags.contains("us-market-movers")
            let isMarketImpact = story.tags.contains("market-moving")
            let isLowImpact = story.tags.contains("low-market-impact")
            let isMaterial = story.tags.contains("material-company-event")

            if isLowImpact && !held && !watched { return nil }
            // Ungrounded major-breaking items without tickers, corroboration, systemic scope, or market impact stay in Wire.
            if story.tags.contains("major-breaking") && !isMarketImpact && !isSystemic && !isCorroborated && !held && !watched && tickers.isEmpty {
                return nil
            }

            let ageSeconds = max(now.timeIntervalSince(story.publishedAt), 0)
            let isSameDay = calendar.isDate(story.publishedAt, inSameDayAs: now)
            let maxAgeHours: Double = (isBreaking || isSystemic || isMarketImpact) ? 20 : 18
            guard isSameDay || ageSeconds <= maxAgeHours * 3600 else { return nil }

            // Require a real importance signal so Top Today never pads with ordinary normal-priority chatter.
            let qualifies =
                isBreaking
                || (isUrgent && (!lowSignal || held || watched || isCorroborated))
                || (isCorroborated && !lowSignal)
                || (isMarketMover && primary)
                || (isSystemic && primary && !story.tags.contains("feature"))
                || (isMarketImpact && (primary || isSystemic || isUrgent) && !story.tags.contains("feature"))
                || (held && (isMaterial || isUrgent || isBreaking))
            guard qualifies else { return nil }

            // Slower 18-hour half-life so a major US-session Fed/tariff/earnings story isn't beaten by a minor 9 PM blurb.
            let hours = ageSeconds / 3600
            let freshness = pow(0.5, hours / 18)
            var weight = 0.0
            if isBreaking { weight += 12.0 }
            else if isUrgent { weight += 7.0 }
            if isCorroborated { weight += 4.0 }
            if isMarketMover { weight += 2.8 }
            if isMarketImpact { weight += 2.5 }
            if isSystemic { weight += 2.0 }
            if held { weight += 3.0 }
            else if watched { weight += 1.2 }
            if isMaterial && primary { weight += 0.8 }

            let srcMult = primary ? 1.3 : lowSignal ? 0.35 : 0.75
            return freshness * max(weight, 1.0) * srcMult
        }

        let scoredCandidates: [(story: Story, score: Double)] = ranked.compactMap { story in
            guard let score = topScore(story) else { return nil }
            return (story, score)
        }.sorted {
            if $0.score != $1.score { return $0.score > $1.score }
            if $0.story.publishedAt != $1.story.publishedAt { return $0.story.publishedAt > $1.story.publishedAt }
            return $0.story.id < $1.story.id
        }

        var top: [Story] = []
        var topWords: [Set<String>] = []

        for candidate in scoredCandidates where top.count < topLimit {
            let story = candidate.story
            let words = keywords(story)
            let overlaps = words.count >= 3 && topWords.contains { existing in
                guard existing.count >= 3 else { return false }
                let shared = existing.intersection(words).count
                let union = existing.union(words).count
                return shared >= 3 && Double(shared) / Double(union) >= 0.3
            }
            if overlaps { continue }
            top.append(story)
            topWords.append(words)
        }

        return assemble(ranked, top: top, now: now, calendar: calendar)
    }

    /// Rebuilds a partition from the Top Today picks saved with the cache, skipping the scoring and ticker scans
    /// so a restored feed can be on screen in the first frame. A full `partitioned` pass replaces it shortly after.
    static func restored(_ stories: [Story], topIDs: [String], now: Date = .now, calendar: Calendar = .current) -> WirePartition {
        guard !stories.isEmpty else { return WirePartition(top: [], wire: [], days: []) }
        let byID = Dictionary(stories.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return assemble(stories, top: topIDs.compactMap { byID[$0] }, now: now, calendar: calendar)
    }

    /// Everything outside Top Today, newest first, grouped by day.
    private static func assemble(_ ranked: [Story], top: [Story], now: Date, calendar: Calendar) -> WirePartition {
        let topIDs = Set(top.map(\.id))
        let wire = ranked
            .filter { !topIDs.contains($0.id) }
            .sorted {
                if $0.publishedAt != $1.publishedAt { return $0.publishedAt > $1.publishedAt }
                return $0.id > $1.id
            }

        var days: [WireDayGroup] = []
        var currentDayStart: Date?
        var currentStories: [Story] = []

        func flushDay() {
            guard let start = currentDayStart, !currentStories.isEmpty else { return }
            let isToday = calendar.isDate(start, inSameDayAs: now)
            let label: String
            if isToday {
                label = "Today"
            } else if calendar.isDateInYesterday(start) {
                label = "Yesterday"
            } else if calendar.isDate(start, equalTo: now, toGranularity: .year) {
                label = start.formatted(.dateTime.month(.abbreviated).day())
            } else {
                label = start.formatted(.dateTime.month(.abbreviated).day().year())
            }
            days.append(WireDayGroup(id: String(Int(start.timeIntervalSince1970)), label: label, isToday: isToday, stories: currentStories))
            currentStories = []
        }

        for story in wire {
            let start = calendar.startOfDay(for: story.publishedAt)
            if currentDayStart != start {
                flushDay()
                currentDayStart = start
            }
            currentStories.append(story)
        }
        flushDay()

        return WirePartition(top: top, wire: wire, days: days)
    }
}
