import SwiftUI
import Charts

struct HoldingSection: View {
    let symbol: String
    let chart: MarketChart?
    @State private var store = PortfolioStore.shared
    @Environment(\.scenePhase) private var phase

    private var spot: (label: String, price: Double)? {
        guard let chart else { return nil }
        return chart.extendedQuote ?? ("Last", chart.price)
    }

    var body: some View {
        content.task(id: phase == .active) {
            guard phase == .active, !store.syncing, (store.snapshot.updated ?? .distantPast).timeIntervalSinceNow < -300 else { return }
            await store.sync()
        }
    }

    @ViewBuilder private var content: some View {
        let positions = store.snapshot.positions(for: symbol).filter { ($0.option?.daysLeft ?? 0) >= 0 }
        if !positions.isEmpty {
            HoldingPositions(symbol: symbol, positions: positions, spot: spot, store: store)
        }
    }
}

struct HoldingPositions: View {
    let symbol: String
    let positions: [Position]
    let spot: (label: String, price: Double)?
    let store: PortfolioStore
    var requestsOptionQuote = true
    var previewQuotes: [String: OptionQuote] = [:]

    var body: some View {
        QuoteSection {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(positions.enumerated()), id: \.element.id) { index, position in
                    if index > 0 { Divider() }
                    PositionCard(symbol: symbol, position: position, spot: spot, store: store,
                                 requestsOptionQuote: requestsOptionQuote, previewQuote: previewQuotes[position.id])
                }
                if positions.contains(where: { store.snapshot.isStale($0.itemID) }) {
                    Text("Brokerage not refreshed · cached")
                        .font(.caption).foregroundStyle(.orange)
                }
            }
        }
    }
}

private struct Stat: Identifiable {
    let label: String
    let value: String
    var tint: Color?
    var id: String { label }
}

private struct StatRows: View {
    let stats: [Stat]

    var body: some View {
        VStack(spacing: 8) {
            ForEach(stats) { stat in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(stat.label).foregroundStyle(.secondary)
                    Spacer(minLength: 8)
                    Text(stat.value).fontWeight(.medium).monospacedDigit()
                        .foregroundStyle(stat.tint ?? .primary)
                        .multilineTextAlignment(.trailing)
                        .numericTextTransition(text: stat.value)
                }
                .font(.footnote)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

struct PositionCard: View {
    let symbol: String
    let position: Position
    let spot: (label: String, price: Double)?
    let store: PortfolioStore
    var requestsOptionQuote = true
    var previewQuote: OptionQuote?
    @State private var fetchedQuote: OptionQuote?
    @State private var scenario: Double?
    @State private var showingDetails = PositionCard.startsExpanded
    @State private var editingCost = false
    @State private var costText = ""
    @Environment(\.scenePhase) private var phase

    private static var startsExpanded: Bool {
        #if DEBUG
        CommandLine.arguments.contains("-expandHoldings")
        #else
        false
        #endif
    }

    private var quote: OptionQuote? { fetchedQuote ?? previewQuote }
    private var estimated: String { position.isEstimated ? "≈" : "" }
    private var multiplier: Double { position.option.map { 100 * abs($0.contracts) } ?? abs(position.quantity) }
    private var estimate: OptionEstimate? {
        guard let quote, let option = position.option else { return nil }
        return OptionEstimate(quote: quote, option: option)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            summary
                .contentShape(Rectangle())
                .onTapGesture {
                    guard position.option != nil else { return }
                    withAnimation(.snappy) { showingDetails.toggle() }
                }
            if let option = position.option, showingDetails {
                VStack(alignment: .leading, spacing: 12) {
                    if let estimate, let spot {
                        scenarioView(option: option, estimate: estimate, spot: spot)
                    }
                    if let breakeven = position.breakeven {
                        Text("Breaks even at \(estimated)\(Money.text(breakeven))\(breakevenMove(breakeven)) at expiry")
                            .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                    }
                    costSection
                    StatRows(stats: optionDetails(option))
                }
                .padding(.top, 4)
                .transition(.opacity)
            }
        }
        .contextMenu {
            Button("Edit cost", systemImage: "pencil") { beginEditingCost() }
        }
        .alert(position.option == nil ? "Average cost per share" : "Premium paid per share", isPresented: $editingCost) {
            TextField("0.00", text: $costText).keyboardType(.decimalPad)
            Button("Save") {
                if let total = position.totalCost(averageCost: costText) {
                    store.setCost(position, total: total)
                }
            }
            .disabled(position.totalCost(averageCost: costText) == nil)
            if position.manualCost != nil {
                Button("Use Brokerage Cost", role: .destructive) { store.setCost(position, total: nil) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(position.option == nil ? "Enter the average cost verified with your brokerage, not the current price. This local override calculates unrealized gain, not daily change. It does not change your brokerage account." : "The price per share, before the ×100 multiplier. This local override does not change your brokerage account.")
        }
        .task(id: phase == .active) {
            guard requestsOptionQuote, let option = position.option, phase == .active else { return }
            while !Task.isCancelled {
                if let fresh = try? await OptionChain.quote(symbol: symbol, option: option) { fetchedQuote = fresh }
                do { try await Task.sleep(for: .seconds(quote?.liveMarket == true ? 20 : 120)) } catch { return }
            }
        }
    }

    private func gain(_ value: Double) -> (text: String, tint: Color)? {
        guard let cost = position.costBasis else { return nil }
        let gain = value - cost
        let percent = cost != 0 ? " (\(Money.percent(gain / abs(cost))))" : ""
        return (estimated + Money.signed(gain) + percent, Money.tint(gain))
    }

    private var current: (label: String, value: Double, gainLabel: String)? {
        guard let option = position.option else {
            guard let value = spot.map({ $0.price * position.quantity }) ?? position.value else { return nil }
            let label = spot.map { $0.label == "Last" ? "Value now" : "Value (\($0.label.lowercased()))" } ?? "Value"
            return (label, value, "Unrealized gain")
        }
        let contracts = 100 * option.contracts
        if let estimate, let spot, !(quote?.liveMarket ?? false) || spot.label != "Last" {
            let session = spot.label == "Last" ? "" : " · \(spot.label.lowercased())"
            return ("Est. value\(session)", estimate.perShare(at: spot.price) * contracts, "Est. gain")
        }
        if let quote {
            return (quote.liveMarket ? "Value at option mid" : "Value at last trade", quote.mark * contracts, "Unrealized gain")
        }
        return position.value.map { ("Brokerage value", $0, "Unrealized gain") }
    }

    private var shortHeading: String {
        guard let option = position.option else {
            return "\(position.quantity.formatted(.number.precision(.fractionLength(0...4)))) shares"
        }
        let date = option.expiration.formatted(.dateTime.month(.abbreviated).day())
        let left = option.daysLeft <= 0 ? "today" : "\(option.daysLeft)d"
        let count = option.contracts == 1 ? "" : " ×\(option.contracts.formatted(.number.precision(.fractionLength(0...2))))"
        return "\(option.title) · \(date) · \(left)\(count)"
    }

    private func beginEditingCost() {
        costText = position.costBasis.map { (abs($0) / multiplier).formatted(.number.precision(.fractionLength(2...4)).grouping(.never)) } ?? ""
        editingCost = true
    }

    private var summary: some View {
        let result = current.flatMap { gain($0.value) }
        let approx = current?.label.hasPrefix("Est.") == true ? "≈" : ""
        let sub = [current.map { approx + Money.text($0.value) }, position.institution].compactMap { $0 }.joined(separator: " · ")
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(shortHeading).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
                Text(sub).font(.caption).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
                    .numericTextTransition(text: sub)
            }
            Spacer(minLength: 0)
            if let result {
                Text(result.text).font(.headline).monospacedDigit().foregroundStyle(result.tint)
                    .lineLimit(1).minimumScaleFactor(0.7)
                    .numericTextTransition(text: result.text)
            } else {
                Button("Set cost") { beginEditingCost() }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
                    .disabled(multiplier == 0 || !multiplier.isFinite)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func breakevenMove(_ breakeven: Double) -> String {
        guard let spot, spot.price != 0 else { return "" }
        return " (\(Money.percent(breakeven / spot.price - 1)))"
    }

    private var costSection: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Text(costLabel).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Text(costValue).fontWeight(.medium).monospacedDigit()
                Button(position.manualCost == nil ? "Set cost" : "Edit cost") { beginEditingCost() }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .controlSize(.mini)
                .disabled(multiplier == 0 || !multiplier.isFinite)
            }
            .font(.footnote)
            if position.manualCost != nil {
                Text("Using your verified cost override").font(.caption).foregroundStyle(.secondary)
            } else if position.costBasis == nil {
                Text("Cost basis unavailable from brokerage and reconciled trade history. Unrealized gain is unavailable, not zero.")
                    .font(.caption).foregroundStyle(.secondary)
            } else if position.isEstimated {
                Text("≈ estimated from trade history").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var costLabel: String {
        guard let option = position.option else { return "Avg cost" }
        return option.contracts < 0 ? "Received" : "Paid"
    }

    private var costValue: String {
        guard let cost = position.costBasis else { return "Unavailable" }
        if position.option == nil {
            return position.quantity == 0 ? "Unavailable" : estimated + Money.text(cost / position.quantity)
        }
        return estimated + Money.text(abs(cost))
    }

    private func optionDetails(_ option: OptionDetail) -> [Stat] {
        var stats: [Stat] = []
        if let quote {
            stats.append(Stat(label: quote.liveMarket ? "Option mid" : "Last option trade", value: "\(Money.text(quote.mark)) / share"))
        }
        if let spot {
            let distance = option.isCall ? spot.price - option.strike : option.strike - spot.price
            let side = spot.price >= option.strike ? "above" : "below"
            stats.append(Stat(label: distance >= 0 ? "In the money" : "Out of the money", value: "\(symbol) \(Money.text(abs(spot.price - option.strike))) \(side) strike"))
        }
        if let estimate { stats.append(Stat(label: "Implied volatility", value: estimate.volatility.formatted(.percent.precision(.fractionLength(0))))) }
        return stats
    }

    @ViewBuilder
    private func scenarioView(option: OptionDetail, estimate: OptionEstimate, spot: (label: String, price: Double)) -> some View {
        let price = scenario ?? spot.price
        let contracts = 100 * option.contracts
        let today = estimate.perShare(at: price) * contracts
        let expiry = option.intrinsic(at: price)
        VStack(alignment: .leading, spacing: 6) {
            payoffChart(option: option, estimate: estimate, spot: spot.price, selected: scenario)
            scenarioHeader(price: price, spot: spot.price)
            Slider(value: Binding(get: { price }, set: { scenario = $0 }), in: (spot.price * 0.85)...(spot.price * 1.15))
                .accessibilityLabel("\(symbol) price")
                .accessibilityValue(Money.text(price))
            HStack(alignment: .top, spacing: 16) {
                outcome(option.contracts < 0 ? "Closed today" : "Sold today", value: today)
                outcome("Held to expiry", value: expiry)
            }
        }
        .sensoryFeedback(.selection, trigger: scenario.map { ($0 / max(spot.price * 0.01, 0.01)).rounded() })
    }

    private func payoffChart(option: OptionDetail, estimate: OptionEstimate, spot: Double, selected: Double?) -> some View {
        let contracts = 100 * option.contracts
        let basis = position.costBasis.map { option.contracts < 0 ? -abs($0) : abs($0) } ?? 0
        let prices = stride(from: spot * 0.85, through: spot * 1.15, by: spot * 0.3 / 40).map { $0 }
        let today = prices.map { ($0, estimate.perShare(at: $0) * contracts - basis) }
        let expiry = prices.map { ($0, option.intrinsic(at: $0) - basis) }
        let values = (today + expiry).map(\.1) + [0]
        let low = values.min() ?? 0, high = values.max() ?? 0
        let pad = max((high - low) * 0.08, 1)
        let yDomain = (low - pad)...(high + pad)
        return Chart {
            RuleMark(y: .value("Zero", 0)).foregroundStyle(.secondary.opacity(0.4)).lineStyle(StrokeStyle(lineWidth: 0.5))
            ForEach(expiry, id: \.0) { point in
                LineMark(x: .value("Price", point.0), y: .value("P/L", point.1), series: .value("When", "At expiry"))
                    .foregroundStyle(.secondary).lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
            }
            ForEach(today, id: \.0) { point in
                LineMark(x: .value("Price", point.0), y: .value("P/L", point.1), series: .value("When", "Today"))
                    .foregroundStyle(Color.accentColor).lineStyle(StrokeStyle(lineWidth: 2))
            }
            RuleMark(x: .value("Now", selected ?? spot)).foregroundStyle(.primary.opacity(0.35)).lineStyle(StrokeStyle(lineWidth: 1))
        }
        .chartXScale(domain: (spot * 0.85)...(spot * 1.15))
        .chartYScale(domain: yDomain)
        .chartLegend(.hidden)
        .chartXAxis { AxisMarks(values: .automatic(desiredCount: 4)) { AxisValueLabel(format: .currency(code: "USD").precision(.fractionLength(0))) } }
        .chartYAxis { AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { AxisGridLine(stroke: StrokeStyle(lineWidth: 0.3)); AxisValueLabel(format: .currency(code: "USD").notation(.compactName).precision(.fractionLength(0))) } }
        .frame(height: 120)
        .accessibilityLabel("Profit or loss by \(symbol) price, today and at expiry")
    }

    private func scenarioHeader(price: Double, spot: Double) -> some View {
        let move: String? = scenario != nil && spot != 0 ? Money.percent(price / spot - 1) : nil
        let formatted: String = Money.text(price)
        return HStack(alignment: .firstTextBaseline) {
            Text("If \(symbol) is \(formatted)").font(.subheadline.weight(.semibold)).monospacedDigit()
                .numericTextTransition(text: formatted)
            if let move {
                Text(move).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer()
            if scenario != nil {
                Button("Reset") { withAnimation(.snappy) { scenario = nil } }.font(.footnote).buttonStyle(.borderless)
            } else {
                Text("Drag to try a price").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func outcome(_ label: String, value: Double) -> some View {
        let change = position.costBasis.map { value - $0 }
        return VStack(alignment: .leading, spacing: 1) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(Money.text(value)).font(.subheadline.weight(.semibold))
                    .numericTextTransition(text: Money.text(value))
                if let change {
                    Text(estimated + Money.signed(change)).font(.caption.weight(.medium)).foregroundStyle(Money.tint(change))
                        .numericTextTransition(text: Money.signed(change))
                }
            }
            .monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
