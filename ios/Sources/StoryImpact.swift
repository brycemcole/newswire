import SwiftUI

nonisolated struct StoryImpact: Decodable, Sendable, Equatable {
    struct Source: Decodable, Sendable, Equatable { let id: String; let title: String }
    struct Price: Decodable, Sendable, Equatable { let value: Double; let at: Date }
    struct Range: Decodable, Sendable, Equatable { let low: Double; let high: Double; let pct: Double }
    struct Example: Decodable, Sendable, Equatable { let symbol: String; let title: String; let at: Date; let movePct: Double }
    struct Similar: Decodable, Sendable, Equatable { let count: Int; let higher: Int; let examples: [Example] }

    let status: String
    let story: Source
    let symbol: String?
    let kind: String?
    let label: String?
    let session: String?
    let price: Price?
    let movedPct: Double?
    let range80: Range?
    let timesEveryday: Double?
    let settling: String?
    let similar: Similar
    let rangeFrom: String?

    /// Recaps and commentary follow a move rather than cause one.
    var isEvent: Bool { kind.map { !["recap", "opinion", "market:market-analysis"].contains($0) } ?? false }
    var isUnusual: Bool { (timesEveryday ?? 0) >= 1.2 }
    /// Before the open this is the same range as the stock's next-day forecast.
    var sharesForecast: Bool { rangeFrom == "next_day_forecast" }
    var isReport: Bool { kind == "earnings" || kind == "guidance" }
    var day: String {
        guard let session, let date = try? Date.ISO8601FormatStyle().parse(session + "T12:00:00Z") else { return "the next" }
        let zone = TimeZone(identifier: "America/New_York")!
        if session == Date.now.formatted(Date.ISO8601FormatStyle(timeZone: zone).year().month().day()) { return "today's" }
        return "\(date.formatted(Date.FormatStyle(timeZone: TimeZone(identifier: "UTC")!).weekday(.wide)))'s"
    }
}

extension NewswireAPI {
    @concurrent func storyImpact(_ query: URLQueryItem) async throws -> StoryImpact {
        let url = baseURL.appending(path: "v1/trading/story-impact").appending(queryItems: [query])
        let (data, response) = try await send(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
        return try Self.decoder().decode(StoryImpact.self, from: data)
    }
}

@Observable final class StoryImpactStore {
    enum Subject { case story(String), symbol(String) }
    private(set) var impact: StoryImpact?

    /// A stock page keeps checking, since its next story can break at any time. A story stops once its session has closed.
    func follow(_ subject: Subject) async {
        while !Task.isCancelled {
            await load(subject)
            if case .story = subject, let impact, impact.status != "ok" { return }
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
        }
    }

    private func load(_ subject: Subject) async {
        guard let baseURL = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { return }
        let query = switch subject {
        case .story(let id): URLQueryItem(name: "story", value: id)
        case .symbol(let symbol): URLQueryItem(name: "symbol", value: symbol)
        }
        do {
            impact = try await NewswireAPI(baseURL: baseURL).storyImpact(query)
        } catch WireError.status(404) {
            impact = nil
        } catch {
            // An old range would keep promising a move that may already have happened.
            if !Task.isCancelled, let at = impact?.price?.at, Date.now.timeIntervalSince(at) > 900 { impact = nil }
        }
    }
}

/// How far a stock could still move on a story.
struct StoryImpactCard: View {
    let impact: StoryImpact
    let symbol: String
    let isStockPage: Bool
    @State private var showingSimilar = false

    /// Nil when there is no company, price or comparable past event, so the page leaves no gap for it.
    init?(_ impact: StoryImpact?, onStockPage: Bool = false) {
        guard let impact, impact.isEvent, let symbol = impact.symbol else { return nil }
        guard (impact.status == "ok" && (onStockPage || impact.timesEveryday != nil)) || (impact.status == "closed" && !onStockPage && impact.movedPct != nil) else { return nil }
        self.impact = impact
        self.symbol = symbol
        isStockPage = onStockPage
        #if DEBUG
        _showingSimilar = State(initialValue: CommandLine.arguments.contains("-similarStories"))
        #endif
    }

    var body: some View {
        if impact.status == "closed" {
            if let moved = impact.movedPct {
                line("\(symbol) \(moved == 0 ? "was unchanged" : "moved \(QuoteFormat.percent(moved))") from this story to that day's close.", systemImage: "chart.line.uptrend.xyaxis")
            }
        } else if isStockPage, impact.sharesForecast {
            QuoteSection("Main story") {
                Text(impact.story.title).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                details
            }
        } else if let range = impact.range80, let price = impact.price, impact.isUnusual || isStockPage {
            QuoteSection("Possible move") { estimate(range: range, price: price.value) }
        } else {
            line("Stories like this haven't moved \(symbol) more than everyday news.", systemImage: "equal")
        }
    }

    @ViewBuilder private func estimate(range: StoryImpact.Range, price: Double) -> some View {
        let money = { (value: Double) in value.formatted(.currency(code: "USD")) }
        VStack(alignment: .leading, spacing: 2) {
            let size = Text("±\(range.pct.formatted(.number.precision(.fractionLength(1))))%").font(.title2.weight(.bold)).monospacedDigit()
                .contentTransition(.numericText(value: range.pct))
            let when = Text("\(symbol) by \(impact.day) close").font(.subheadline).foregroundStyle(.secondary)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 8) { size; when }
                VStack(alignment: .leading, spacing: 2) { size; when }
            }
            if isStockPage {
                Text(impact.story.title).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .accessibilityElement(children: .combine)
        PriceRangeBar(low: range.low, high: range.high, estimate: price, from: nil, fromLabel: "Now", format: money).padding(.top, 4)
        details
    }

    @ViewBuilder private var details: some View {
        Text(summary).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if !impact.similar.examples.isEmpty {
            DisclosureGroup(isExpanded: $showingSimilar) {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(impact.similar.examples, id: \.title) { example in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(example.title).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                                Text("\(example.symbol) · \(example.at.formatted(.dateTime.month(.abbreviated).day()))").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            Text(QuoteFormat.percent(example.movePct)).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(QuoteFormat.color(example.movePct))
                        }
                        .accessibilityElement(children: .combine)
                    }
                    Text("Moves run from when each story arrived to that day's close. \(impact.similar.higher.formatted()) of \(impact.similar.count.formatted()) similar stories ended higher.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 8)
            } label: {
                Text("What similar stories did").font(.subheadline.weight(.semibold)).frame(minHeight: 36)
            }
            .tint(.secondary)
            .foregroundStyle(.primary)
        }
    }

    private var summary: String {
        var parts: [String] = []
        if let moved = impact.movedPct { parts.append(moved == 0 ? "No move since the story." : "Moved \(QuoteFormat.percent(moved)) since the story.") } else { parts.append("It hasn't traded since the story.") }
        if !impact.sharesForecast, let times = impact.timesEveryday, let label = impact.label {
            parts.append(impact.isUnusual ? "\(label) news usually leaves \(times.formatted(.number.precision(.fractionLength(0...1)))) times the range of everyday news." : "The range is about the same as for everyday news.")
        }
        if impact.isReport, impact.settling == "before_open" { parts.append("After earnings, the range usually shrinks by about a third in the first 30 minutes of trading.") }
        return parts.joined(separator: " ")
    }

    private func line(_ text: String, systemImage: String) -> some View {
        Label(text, systemImage: systemImage).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}
