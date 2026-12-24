import SwiftUI

nonisolated struct NextDayForecast: Decodable, Sendable {
    struct Baseline: Decodable, Sendable { let kind: String; let price: Double }
    struct Expected: Decodable, Sendable { let price: Double; let changePct: Double }
    struct Range: Decodable, Sendable { let low: Double; let high: Double; let lowPct: Double; let highPct: Double }
    struct Input: Decodable, Sendable, Identifiable {
        let id: String
        let group: String
        let label: String
        let reading: String
        let effectPct: Double?
    }
    struct Event: Decodable, Sendable { let at: Date; let title: String }
    struct Headline: Decodable, Sendable, Identifiable { let id: String; let title: String; let source: String; let at: Date }
    struct News: Decodable, Sendable { let status: String; let stories: [Headline] }
    struct Tested: Decodable, Sendable { let days: Int; let coverage: Double; let closesOnly: Bool }

    struct Learning: Decodable, Sendable {
        struct Story: Decodable, Sendable, Identifiable { let id: String; let title: String; let source: String; let at: Date; let effectPct: Double }
        let status: String
        let hours: Int
        let storiesRead: Int
        let storiesPct: Double
        let storiesWeight: Double
        let marketsWeight: Double
        let stories: [Story]
    }

    let symbol: String
    let notes: [String]
    let forecastAt: Date
    let targetSession: String
    let baseline: Baseline?
    let expected: Expected?
    let range80: Range?
    let probUp: Double?
    let inputs: [Input]
    let comingUp: [Event]
    let news: News
    let tested: Tested
    let learning: Learning?

    var targetDay: String {
        guard let date = try? Date.ISO8601FormatStyle().parse(targetSession + "T12:00:00Z") else { return targetSession }
        return date.formatted(Date.FormatStyle(timeZone: TimeZone(identifier: "UTC")!).weekday(.wide).month(.abbreviated).day())
    }
    var fromPrice: String { baseline?.kind == "current_price" ? "the price now" : "the last close" }
    /// An older answer may point at a session that has already closed.
    func isCurrent(at now: Date = .now) -> Bool {
        let age = now.timeIntervalSince(forecastAt)
        guard age >= 0, age < 3 * 3600,
              let day = try? Date.ISO8601FormatStyle().parse(targetSession + "T12:00:00Z"),
              let session = MarketClock.session(on: day) else { return false }
        return now < session.end
    }
}

@Observable final class NextDayStore {
    private(set) var forecast: NextDayForecast?
    private(set) var failure: String?
    /// The server predates this feature, so there is nothing to show or retry.
    private(set) var unsupported = false

    static func supports(_ symbol: String, instrument: String?) -> Bool {
        ["EQUITY", "ETF"].contains(instrument) && !symbol.contains { ".=^".contains($0) }
    }

    func refresh(_ symbol: String) async {
        do {
            guard let baseURL = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { throw WireError.configuration }
            let found: NextDayForecast = try await NewswireAPI(baseURL: baseURL).quantRequest(path: "v1/trading/next-day", symbol: symbol)
            guard !Task.isCancelled else { return }
            guard found.symbol.uppercased() == symbol.uppercased(), found.isCurrent() else {
                forecast = nil
                failure = "No current forecast is available."
                return
            }
            forecast = found
            failure = nil
        } catch WireError.status(404) {
            unsupported = true
        } catch {
            guard !Task.isCancelled else { return }
            if forecast?.isCurrent() != true || forecast?.symbol.uppercased() != symbol.uppercased() { forecast = nil }
            failure = "The forecast couldn't be loaded."
        }
    }
}

struct NextDaySection: View {
    let symbol: String
    let isStock: Bool
    let format: (Double) -> String
    @State private var store = NextDayStore()
    @State private var story = StoryImpactStore()
    @State private var showingInputs = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if !store.unsupported {
                VStack(alignment: .leading, spacing: 20) {
                    QuoteSection("Newswire forecast") { content }
                    StoryImpactCard(story.impact, onStockPage: true)
                }
            }
        }
        .task(id: phase == .active) {
            if phase == .active, isStock { await story.follow(.symbol(symbol)) }
        }
        .task(id: phase == .active) {
            guard phase == .active else { return }
            while !Task.isCancelled, !store.unsupported {
                await store.refresh(symbol)
                #if DEBUG
                if CommandLine.arguments.contains("-nextDayInputs") { showingInputs = store.forecast != nil }
                #endif
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        .sheet(isPresented: $showingInputs) {
            if let forecast = store.forecast { NextDayInputs(forecast: forecast, format: format) }
        }
    }

    @ViewBuilder private var content: some View {
        if let forecast = store.forecast, let expected = forecast.expected, let range = forecast.range80, let baseline = forecast.baseline {
            VStack(alignment: .leading, spacing: 2) {
                let price = Text(format(expected.price)).font(.title2.weight(.bold)).monospacedDigit()
                    .contentTransition(.numericText(value: expected.price))
                let change = Text(QuoteFormat.percent(expected.changePct)).font(.subheadline.weight(.semibold)).monospacedDigit()
                    .foregroundStyle(QuoteFormat.color(expected.changePct))
                let chance = forecast.probUp.map { Text("\(Int(($0 * 100).rounded()))% chance up").font(.subheadline).foregroundStyle(.secondary).monospacedDigit() }
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) { price; change; Spacer(minLength: 8); chance }
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) { price; change }
                        chance
                    }
                }
                Text("Estimated close \(forecast.targetDay), from \(forecast.fromPrice)").font(.caption).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            PriceRangeBar(low: range.low, high: range.high, estimate: expected.price, from: baseline.price, fromLabel: baseline.kind == "current_price" ? "Now" : "Last close", format: format)
                .padding(.top, 4)
            if let learning = forecast.learning, learning.status == "learning", learning.storiesRead > 0 {
                let effect = NextDayInputs.dollars(learning.storiesPct, of: baseline.price)
                Text(NextDayInputs.cents(learning.storiesPct, of: baseline.price) == 0 ? "\(learning.storiesRead.formatted()) stories read in the past day. They don't change this estimate right now." : "\(learning.storiesRead.formatted()) stories in the past day moved this \(effect).")
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit().contentTransition(.numericText(value: learning.storiesPct))
                    .fixedSize(horizontal: false, vertical: true)
            }
            notes(forecast)
            if let next = upcoming(forecast) {
                Label(next, systemImage: "calendar").font(.caption).foregroundStyle(.secondary)
            }
            Button { showingInputs = true } label: {
                HStack {
                    Text("What went into this").font(.subheadline.weight(.semibold))
                    Spacer(minLength: 8)
                    if store.failure != nil {
                        Text("Refresh failed · \(forecast.forecastAt.formatted(date: .omitted, time: .shortened))").font(.caption).foregroundStyle(.orange)
                    }
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                .frame(minHeight: 36).contentShape(.rect)
            }
            .buttonStyle(.plain)
        } else if let forecast = store.forecast {
            Text("No forecast for \(forecast.targetDay)").font(.subheadline.weight(.semibold))
            notes(forecast)
        } else if let failure = store.failure {
            HStack {
                Text(failure).font(.subheadline).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button("Try Again") { Task { await store.refresh(symbol) } }.font(.subheadline.weight(.semibold)).tint(Color.wireAccent)
            }
            .frame(minHeight: 36)
        } else {
            ProgressView().frame(maxWidth: .infinity, minHeight: 96)
        }
    }

    private func notes(_ forecast: NextDayForecast) -> some View {
        ForEach(forecast.notes, id: \.self) { note in
            Text(note).font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// "Core PCE Price Index m/m, Final GDP q/q at 8:30 AM" for the first scheduled time before the close.
    private func upcoming(_ forecast: NextDayForecast) -> String? {
        let due = forecast.comingUp.filter { $0.at > .now }
        guard let first = due.first else { return nil }
        let titles = due.filter { $0.at == first.at }.map(\.title)
        let day = Calendar.current.isDateInToday(first.at) ? "" : "\(first.at.formatted(.dateTime.weekday(.abbreviated))) "
        return "\(titles.prefix(2).joined(separator: ", ")), \(day)\(first.at.formatted(date: .omitted, time: .shortened))"
    }
}

/// An 80% range with the estimate on it, and the price it starts from when that differs.
struct PriceRangeBar: View {
    let low: Double
    let high: Double
    let estimate: Double
    let from: Double?
    let fromLabel: String
    let format: (Double) -> String

    var body: some View {
        let start = min(low, from ?? low), spread = max(max(high, from ?? high) - start, .ulpOfOne)
        let place = { (value: Double) in (value - start) / spread }
        VStack(alignment: .leading, spacing: 6) {
            GeometryReader { geometry in
                let width = geometry.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(.quaternary).frame(height: 6)
                    Capsule().fill(Color.wireAccent.opacity(0.35)).frame(width: (place(high) - place(low)) * width, height: 6)
                        .offset(x: place(low) * width)
                    if let from { Capsule().fill(.secondary).frame(width: 2, height: 14).offset(x: place(from) * (width - 2)) }
                    Circle().fill(Color.wireAccent).frame(width: 12, height: 12)
                        .overlay(Circle().stroke(.background, lineWidth: 2))
                        .offset(x: place(estimate) * (width - 12))
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 16)
            ViewThatFits(in: .horizontal) {
                HStack { lowText; Spacer(); fromText; Spacer(); highText }
                VStack(alignment: .leading, spacing: 2) { HStack { lowText; Spacer(); highText }; fromText }
            }
            .font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("80% range from \(format(low)) to \(format(high)), \(from == nil ? "now" : "estimate") \(format(estimate))\(from.map { ", \(fromLabel.lowercased()) \(format($0))" } ?? "")")
    }

    private var lowText: some View { Text(format(low)) }
    private var highText: some View { Text(format(high)) }
    private var fromText: some View { Text("\(fromLabel) \(format(from ?? estimate))").fontWeight(.regular) }
}

private struct NextDayInputs: View {
    let forecast: NextDayForecast
    let format: (Double) -> String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                section("Estimate", inputs("estimate"), note: estimateNote)
                if !movers.isEmpty {
                    Section("Stories moving it most") {
                        ForEach(movers) { story in
                            row(story.title, "\(story.source) · \(story.at.formatted(date: .omitted, time: .shortened))", Self.dollars(story.effectPct, of: start), color(story.effectPct))
                        }
                    }
                }
                section("Range", inputs("range"), note: "Compared with an average day. In tests on \(forecast.tested.days.formatted()) past days\(forecast.tested.closesOnly ? " using closing prices" : ""), \(Int((forecast.tested.coverage * 100).rounded()))% of closes landed inside a range like this one. The goal is 80%.")
                section("Saved but not counted", inputs("recorded"), note: "These didn't predict the next close on days they weren't fitted to, so they don't change the estimate. They're saved with each forecast to be tested again.")
                if !forecast.comingUp.isEmpty {
                    Section("Before this close") {
                        ForEach(Array(forecast.comingUp.enumerated()), id: \.offset) { _, event in
                            LabeledContent(event.title) { Text(event.at.formatted(.dateTime.weekday(.abbreviated).hour().minute())) }
                        }
                    }
                }
                if forecast.learning == nil, !forecast.news.stories.isEmpty {
                    Section("Headlines since the close") {
                        ForEach(forecast.news.stories) { story in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(story.title).font(.subheadline)
                                Text("\(story.source) · \(story.at.formatted(date: .omitted, time: .shortened))").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle("\(forecast.symbol) forecast")
            .navigationSubtitle("Updated \(forecast.forecastAt.formatted(date: .omitted, time: .shortened))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    private var start: Double { forecast.baseline?.price ?? 0 }
    private var estimateNote: String {
        let price = "The live price already reflects the news, so it counts the most."
        guard let learning = forecast.learning, learning.status == "learning" else { return price }
        let weight = { (value: Double) in value.formatted(.percent.precision(.fractionLength(0))) }
        return "\(price) Stories and live markets are tested every hour on what prices did next, and count only while they make the estimate more accurate. After \(learning.hours.formatted()) hours, stories count for \(weight(learning.storiesWeight)) of their full effect and live markets for \(weight(learning.marketsWeight))."
    }

    private var movers: [NextDayForecast.Learning.Story] {
        guard let learning = forecast.learning, learning.status == "learning" else { return [] }
        return learning.stories.prefix(5).filter { Self.cents($0.effectPct, of: start) != 0 }
    }

    private func inputs(_ group: String) -> [NextDayForecast.Input] { forecast.inputs.filter { $0.group == group } }

    @ViewBuilder private func section(_ title: String, _ inputs: [NextDayForecast.Input], note: String) -> some View {
        if !inputs.isEmpty {
            Section {
                ForEach(inputs) { input in
                    if let effect = input.effectPct {
                        let range = input.group == "range"
                        row(input.label, input.reading, range ? Self.width(effect.rounded()) : Self.dollars(effect, of: start), range ? .secondary : color(effect))
                    } else {
                        row(input.label, input.reading, nil, .secondary)
                    }
                }
            } header: { Text(title) } footer: { Text(note) }
        }
    }

    private func row(_ title: String, _ detail: String, _ effect: String?, _ color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline)
                Text(detail).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer(minLength: 8)
            if let effect { Text(effect).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(color) }
        }
        .accessibilityElement(children: .combine)
    }

    private func color(_ pct: Double) -> Color {
        Self.cents(pct, of: start) == 0 ? .secondary : QuoteFormat.color(pct)
    }

    static func cents(_ pct: Double, of price: Double) -> Double { (price * pct).rounded() }
    static func dollars(_ pct: Double, of price: Double) -> String {
        let value = cents(pct, of: price) / 100
        return "\(value > 0 ? "+" : value < 0 ? "−" : "")\(abs(value).formatted(.currency(code: "USD")))"
    }

    private static func width(_ effect: Double) -> String {
        effect == 0 ? "Average" : "\(Int(abs(effect)))% \(effect > 0 ? "wider" : "narrower")"
    }
}
