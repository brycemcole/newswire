import SwiftUI

struct HomePortfolioCard: View {
    let now: Date
    @State private var portfolio = PortfolioStore.shared
    @State private var board = MarketBoard.shared
    @State private var held = HeldOptionQuotes.shared
    @Environment(\.scenePhase) private var scenePhase

    private struct Move {
        var dollars = 0.0
        var count = 0
        var expected = 0

        mutating func add(_ amount: Double) {
            guard amount.isFinite else { return }
            dollars += amount
            count += 1
        }

        var incomplete: Bool { count > 0 && count < expected }

        func percent(base: Double?) -> String? {
            guard count > 0, !incomplete, let base, base > 0 else { return nil }
            return HomeFormat.percent(dollars / base * 100)
        }
    }

    private struct Glance {
        let value: Double?
        let caption: String
        var regular = Move()
        var extended = Move()
        var extendedLabel: String?

        var close: Double? {
            guard let value, extended.count == 0 || extended.count == extended.expected else { return nil }
            return value - extended.dollars
        }
    }

    private var glance: Glance? {
        let snapshot = portfolio.snapshot
        let positions = HomeSymbols.positions
        guard !positions.isEmpty || snapshot.cash != 0 || snapshot.reportedValue != nil else { return nil }
        let rows = PositionMoversCard.rows(positions: positions, quotes: board.quotes, options: held.quotes, now: now, snapshot: snapshot)
        let rowValues = Dictionary(rows.map { ($0.id, $0.value) }, uniquingKeysWith: { first, _ in first })
        let marginAddBack = -(snapshot.marginLoan ?? 0)
        let value: Double?
        if snapshot.positions.isEmpty && !positions.isEmpty {
            // The briefing demo doesn't write positions to the brokerage store.
            value = rows.allSatisfy { $0.value != nil } ? rows.compactMap(\.value).reduce(0, +) : nil
        } else if snapshot.reportedValue == nil && snapshot.positions.contains(where: { $0.value == nil }) {
            value = nil
        } else {
            value = snapshot.totalValue + marginAddBack + LiveDayChange.adjustment(rows, positions: positions)
        }
        let caption: String
        if snapshot.itemIDs.contains(where: snapshot.isStale) {
            caption = "Portfolio · Sync needed"
        } else if let sync = snapshot.aggregateSyncedAt, now.timeIntervalSince(sync) > 6 * 3600 {
            caption = "Portfolio · Synced \(HomeFormat.since(sync, now: now))"
        } else {
            caption = "Portfolio"
        }
        var result = Glance(value: value, caption: caption)
        guard let session = MarketClock.lastSession(at: now) else { return result }
        for position in positions {
            let basis = IntradayPositionBasis.resolve(for: position, in: snapshot, now: now)
            if let option = position.option {
                guard option.daysLeft >= 0 else { continue }
                result.regular.expected += 1
                if let basis {
                    guard let todayCost = basis.todayCost, let optValue = rowValues[position.id] ?? nil, option.contracts != 0 else { continue }
                    if abs(basis.priorQuantity) <= 1e-9 {
                        result.regular.add(optValue - todayCost)
                    } else if let contract = held.quotes[position.id], let change = contract.change,
                              let traded = contract.lastTrade, traded >= session.start, traded <= min(session.end, now) {
                        result.regular.add(basis.priorQuantity * 100 * change + optValue * (basis.todayQuantity / option.contracts) - todayCost)
                    }
                    continue
                }
                guard let contract = held.quotes[position.id], let change = contract.change,
                      let traded = contract.lastTrade, traded >= session.start, traded <= min(session.end, now) else { continue }
                result.regular.add(change * 100 * option.contracts)
                continue
            }
            result.regular.expected += 1
            // A tracking ETF is not an observed move in the fund itself.
            guard position.proxySymbol == nil else { continue }
            result.extended.expected += 1
            let symbol = HomeSymbols.normalize(position.symbol)
            guard let quote = board.quotes[symbol], board.freshness(of: symbol, now: now) != .unavailable,
                  let regularAt = quote.regularObservedAt, regularAt >= session.start,
                  regularAt <= now.addingTimeInterval(60), regularAt <= session.end.addingTimeInterval(60),
                  min(now, session.end).timeIntervalSince(regularAt) <= QuoteFreshness.liveWindow,
                  quote.regularPrice > 0 else { continue }
            let previous = quote.regularPreviousClose
            let extendedTrade: Date? = {
                guard now >= session.end, quote.extendedLabel != nil, let trade = quote.observedAt,
                      trade >= session.end, trade > regularAt, trade <= now.addingTimeInterval(60), quote.price > 0 else { return nil }
                return trade
            }()
            func recordExtendedLabel() {
                let label = quote.extendedDescription
                if result.extendedLabel == nil || result.extendedLabel == label {
                    result.extendedLabel = label
                } else {
                    result.extendedLabel = "Overnight"
                }
            }
            if let basis {
                guard let todayCost = basis.todayCost else { continue }
                let priorValid = abs(basis.priorQuantity) <= 1e-9 || (previous ?? 0) > 0
                let priorRegular = priorValid ? basis.priorQuantity * (quote.regularPrice - (previous ?? 0)) : 0
                switch basis.timing {
                case .extended:
                    if abs(basis.priorQuantity) <= 1e-9 {
                        result.regular.expected = max(0, result.regular.expected - 1)
                    } else if priorValid {
                        result.regular.add(priorRegular)
                    }
                    if extendedTrade != nil {
                        result.extended.add(basis.priorQuantity * (quote.price - quote.regularPrice) + basis.todayQuantity * quote.price - todayCost)
                        recordExtendedLabel()
                    }
                case .regular:
                    if priorValid {
                        result.regular.add(priorRegular + basis.todayQuantity * quote.regularPrice - todayCost)
                    }
                    if extendedTrade != nil {
                        result.extended.add(position.quantity * (quote.price - quote.regularPrice))
                        recordExtendedLabel()
                    }
                case .unknown:
                    if now < session.end {
                        if priorValid {
                            result.regular.add(priorRegular + basis.todayQuantity * quote.regularPrice - todayCost)
                        }
                    } else if priorValid {
                        result.regular.add(priorRegular + basis.todayQuantity * quote.price - todayCost)
                        if abs(basis.priorQuantity) <= 1e-9 {
                            result.extended.expected = max(0, result.extended.expected - 1)
                        } else if extendedTrade != nil {
                            result.extended.add(basis.priorQuantity * (quote.price - quote.regularPrice))
                            recordExtendedLabel()
                        }
                    }
                }
                continue
            }
            if let previous, previous > 0 {
                result.regular.add(position.quantity * (quote.regularPrice - previous))
            }
            guard extendedTrade != nil else { continue }
            result.extended.add(position.quantity * (quote.price - quote.regularPrice))
            recordExtendedLabel()
        }
        return result
    }

    var body: some View {
        if let glance {
            Button { AppNavigator.shared.select(.portfolio) } label: {
                HStack(spacing: 8) {
                    Group {
                        if glance.extendedLabel == nil {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(glance.caption).font(.caption).foregroundStyle(.secondary)
                                ViewThatFits(in: .horizontal) {
                                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                                        balance(glance)
                                        dayChange(glance)
                                    }
                                    VStack(alignment: .leading, spacing: 4) {
                                        balance(glance)
                                        dayChange(glance)
                                    }
                                }
                            }
                        } else {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 12) {
                                    headline(glance)
                                    Spacer(minLength: 0)
                                    moves(glance)
                                }
                                VStack(alignment: .leading, spacing: 8) {
                                    headline(glance)
                                    moves(glance)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
                .monospacedDigit()
                .padding(.horizontal, 16).padding(.vertical, 11)
                .contentShape(.rect)
                .homeCard()
                .accessibilityElement(children: .combine)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens Portfolio")
            .task(id: scenePhase == .active ? HomeSymbols.positions.filter { $0.option != nil }.map(\.id) : []) {
                await refreshOptions()
            }
        }
    }

    private func headline(_ glance: Glance) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(glance.caption).font(.caption).foregroundStyle(.secondary)
            balance(glance)
        }
    }

    private func balance(_ glance: Glance) -> some View {
        Text(glance.value.map { Money.whole($0) } ?? "—")
            .font(.system(.title3, design: .rounded, weight: .semibold))
            .numericTextTransition(value: glance.value)
            .privacySensitive()
    }

    @ViewBuilder private func dayChange(_ glance: Glance) -> some View {
        let move = glance.regular
        if move.count > 0 {
            let percent = move.percent(base: glance.value.map { $0 - move.dollars })
            Text(HomeFormat.dollars(move.dollars) + (percent.map { " (\($0))" } ?? ""))
                .font(.system(.subheadline, design: .rounded, weight: .medium))
                .foregroundStyle(HomeFormat.tint(move.dollars))
                .numericTextTransition(value: move.dollars)
                .privacySensitive()
        }
    }

    private func moves(_ glance: Glance) -> some View {
        // Keep both rows in dollars when there isn't a comparable percentage for each session.
        let base = glance.regular.incomplete || glance.regular.count == 0 ? nil : glance.close
        return Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 3) {
            row("Today", glance.regular, base: base.map { $0 - glance.regular.dollars })
            if let label = glance.extendedLabel {
                row(label, glance.extended, base: base)
            }
        }
        .font(.caption)
        .privacySensitive()
    }

    private func row(_ label: String, _ move: Move, base: Double?) -> some View {
        GridRow {
            Text(label)
                .foregroundStyle(.secondary)
            Text(move.count > 0 ? HomeFormat.dollars(move.dollars) : "—")
                .font(.system(.subheadline, design: .rounded, weight: .semibold))
                .foregroundStyle(HomeFormat.tint(move.dollars))
                .gridColumnAlignment(.trailing)
            if let percent = move.percent(base: base) {
                Text(percent).foregroundStyle(.secondary).gridColumnAlignment(.trailing)
            }
        }
    }

    private func refreshOptions() async {
        guard scenePhase == .active, !FinancialFreshnessPreview.active, HomeSymbols.positions.contains(where: { $0.option != nil }) else { return }
        while !Task.isCancelled {
            await held.refresh(HomeSymbols.positions)
            do { try await Task.sleep(for: .seconds(held.quotes.values.contains(where: \.liveMarket) ? 30 : 120)) } catch { return }
        }
    }
}
