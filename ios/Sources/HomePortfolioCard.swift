import SwiftUI

enum PortfolioGlance {
    struct Move {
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

    struct LastChange {
        let dollars: Double
        let percent: String?
        let label: String?
        let incomplete: Bool
    }

    struct Glance {
        let value: Double?
        let caption: String
        let syncNeeded: Bool
        var regular = Move()
        var extended = Move()
        var extendedLabel: String?

        var close: Double? {
            guard let value, extended.count == 0 || extended.count == extended.expected else { return nil }
            return value - extended.dollars
        }

        var lastChange: LastChange? {
            if extended.count > 0 {
                return LastChange(dollars: extended.dollars, percent: extended.percent(base: close), label: extendedLabel, incomplete: extended.incomplete)
            }
            if regular.count > 0 {
                return LastChange(dollars: regular.dollars, percent: regular.percent(base: value.map { $0 - regular.dollars }), label: nil, incomplete: regular.incomplete)
            }
            return nil
        }
    }

    static func compute(snapshot: PortfolioSnapshot, positions: [Position], quotes: [String: MarketQuote],
                        options: [String: OptionQuote], freshness: (String) -> QuoteFreshness?, now: Date) -> Glance? {
        guard !positions.isEmpty || snapshot.cash != 0 || snapshot.reportedValue != nil else { return nil }
        let rows = PositionMoversCard.rows(positions: positions, quotes: quotes, options: options, now: now, snapshot: snapshot)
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
        let syncNeeded = snapshot.itemIDs.contains(where: snapshot.isStale)
        let caption: String
        if syncNeeded {
            caption = "Portfolio · Sync needed"
        } else if let sync = snapshot.aggregateSyncedAt, now.timeIntervalSince(sync) > 6 * 3600 {
            caption = "Portfolio · Synced \(HomeFormat.since(sync, now: now))"
        } else {
            caption = "Portfolio"
        }
        var result = Glance(value: value, caption: caption, syncNeeded: syncNeeded)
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
                    } else if let contract = options[position.id], let change = contract.change,
                              let traded = contract.lastTrade, traded >= session.start, traded <= min(session.end, now) {
                        result.regular.add(basis.priorQuantity * 100 * change + optValue * (basis.todayQuantity / option.contracts) - todayCost)
                    }
                    continue
                }
                guard let contract = options[position.id], let change = contract.change,
                      let traded = contract.lastTrade, traded >= session.start, traded <= min(session.end, now) else { continue }
                result.regular.add(change * 100 * option.contracts)
                continue
            }
            result.regular.expected += 1
            // A tracking ETF is not an observed move in the fund itself.
            guard position.proxySymbol == nil else { continue }
            result.extended.expected += 1
            let symbol = HomeSymbols.normalize(position.symbol)
            guard let quote = quotes[symbol], freshness(symbol) != .unavailable,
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
}
