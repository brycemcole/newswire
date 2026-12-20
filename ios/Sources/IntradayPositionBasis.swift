import Foundation

nonisolated struct IntradayAdd: Codable, Sendable, Equatable {
    let priorQuantity: Double
    /// Total cost basis recorded when this intraday increase was observed (used when `priorQuantity == 0`).
    var costBasis: Double?
    /// Total cost basis observed before the intraday increase (used when `priorQuantity != 0`).
    var priorCostBasis: Double?
}

nonisolated struct ItemSessionBaseline: Codable, Sendable, Equatable {
    /// ET start-of-day of the regular session whose opening holdings are recorded in `quantities`.
    let sessionDay: Date
    /// Signed quantities (`option.contracts` for options, `position.quantity` for stocks) by `position.id`.
    let quantities: [String: Double]
    /// Total reported/manual cost basis recorded alongside `quantities` by `position.id`.
    let costBases: [String: Double]
    /// Positions that opened or grew during `sessionDay` before appearing in transaction history.
    var intradayAdds: [String: IntradayAdd]
    /// Canonical option contract keys present at the opening baseline, used to avoid false adds when a broker rotates `securityId`.
    var optionKeys: [String]? = nil
}

/// Splits an open position between units held before the current trading day and units opened during it,
/// so day change measures new buys from entry cost rather than from yesterday's close.
nonisolated struct IntradayPositionBasis: Sendable, Equatable {
    enum Timing: Sendable, Equatable {
        case regular
        case extended
        case unknown
    }

    let priorQuantity: Double
    let todayQuantity: Double
    /// Signed cost basis of the lots opened today (positive for longs, negative for shorts), or nil when entry cost is unavailable.
    let todayCost: Double?
    /// True when inferred from a prior sync and position cost basis rather than exact trade records.
    let estimated: Bool
    let timing: Timing

    static func targetQuantity(for position: Position) -> Double {
        position.option?.contracts ?? position.quantity
    }

    static func resolve(for position: Position, in snapshot: PortfolioSnapshot, now: Date) -> IntradayPositionBasis? {
        guard let session = MarketClock.lastSession(at: now) else { return nil }
        let sessionDay = MarketClock.calendar.startOfDay(for: session.start)
        let tradingStart = MarketClock.tradingDayStart(for: session.start)
        let todayET = MarketClock.calendar.startOfDay(for: now)
        let maxDay = max(todayET, MarketClock.nextSessionDay(after: sessionDay) ?? todayET)
        let target = targetQuantity(for: position)
        guard target.isFinite, target != 0 else { return nil }

        let history = snapshot.histories?.first { $0.itemID == position.itemID && $0.version == 1 }
        let matched = history.map { matchedTrades(for: position, in: $0) } ?? []

        if let fromTrades = resolveFromTrades(position: position, target: target, trades: matched,
                                              session: session, sessionDay: sessionDay,
                                              tradingStart: tradingStart, maxDay: maxDay) {
            return fromTrades
        }

        // Fall back to the local baseline only when history does not already show an open pre-today position
        // (for a newly opened lot) or an ambiguous trade/transfer today.
        guard let baseline = snapshot.sessionBaselines?[position.itemID],
              MarketClock.calendar.isDate(baseline.sessionDay, inSameDayAs: sessionDay),
              let add = baseline.intradayAdds[position.id] else { return nil }
        if !hasNoBlockingHistory(matched, priorQuantity: add.priorQuantity, isOption: position.option != nil,
                                 sessionDay: sessionDay, tradingStart: tradingStart, maxDay: maxDay) {
            return nil
        }

        let currentCost = position.costBasis ?? add.costBasis

        if abs(add.priorQuantity) <= 1e-9 {
            let validCost = currentCost.flatMap { $0.isFinite && $0 != 0 && (target > 0) == ($0 > 0) ? $0 : nil }
            return IntradayPositionBasis(priorQuantity: 0, todayQuantity: target, todayCost: validCost,
                                         estimated: true, timing: .unknown)
        }
        guard add.priorQuantity * target > 0, abs(target) > abs(add.priorQuantity) + 1e-6 else { return nil }
        let addedQuantity = target - add.priorQuantity
        let addedCost: Double? = {
            guard let currentCost, currentCost.isFinite, let priorCost = add.priorCostBasis, priorCost.isFinite else { return nil }
            let delta = currentCost - priorCost
            return delta.isFinite && delta != 0 && (addedQuantity > 0) == (delta > 0) ? delta : nil
        }()
        return IntradayPositionBasis(priorQuantity: add.priorQuantity, todayQuantity: addedQuantity,
                                     todayCost: addedCost, estimated: true, timing: .unknown)
    }

    static func updatedBaselines(previous: PortfolioSnapshot,
                                 outcomes: [String: PortfolioItemSync],
                                 syncedAt: Date) -> [String: ItemSessionBaseline]? {
        guard let session = MarketClock.lastSession(at: syncedAt) else { return previous.sessionBaselines }
        let sessionDay = MarketClock.calendar.startOfDay(for: session.start)
        let tradingStart = MarketClock.tradingDayStart(for: session.start)
        let todayET = MarketClock.calendar.startOfDay(for: syncedAt)
        let maxDay = max(todayET, MarketClock.nextSessionDay(after: sessionDay) ?? todayET)
        let previousSessionEnd = MarketClock.previousSession(before: sessionDay)?.end
        var result = (previous.sessionBaselines ?? [:]).filter { outcomes[$0.key] != nil }

        for (itemID, outcome) in outcomes {
            switch outcome {
            case .failed:
                result[itemID] = previous.sessionBaselines?[itemID]
            case let .synced(parsed):
                let freshQuantities = Dictionary(parsed.positions.map { ($0.id, targetQuantity(for: $0)) }, uniquingKeysWith: { _, last in last })
                let freshCosts = Dictionary(parsed.positions.compactMap { position in
                    position.costBasis.flatMap { $0.isFinite ? (position.id, $0) : nil }
                }, uniquingKeysWith: { _, last in last })
                let freshOptionKeys = Array(Set(parsed.positions.compactMap(optionKey(for:)))).sorted()

                let priorBaseline = previous.sessionBaselines?[itemID]
                if let priorBaseline, MarketClock.calendar.isDate(priorBaseline.sessionDay, inSameDayAs: sessionDay) {
                    let baselineOptionKeys: Set<String> = if let saved = priorBaseline.optionKeys {
                        Set(saved)
                    } else {
                        Set(previous.positions.filter { $0.itemID == itemID && priorBaseline.quantities[$0.id] != nil }.compactMap(optionKey(for:)))
                    }
                    var adds = computeAdds(positions: parsed.positions,
                                           baselineQuantities: priorBaseline.quantities,
                                           baselineCosts: priorBaseline.costBases,
                                           baselineOptionKeys: baselineOptionKeys,
                                           history: parsed.history,
                                           sessionDay: sessionDay,
                                           tradingStart: tradingStart,
                                           maxDay: maxDay)
                    // Keep the opening cost observed earlier if a later sync temporarily omits it.
                    for (id, existing) in priorBaseline.intradayAdds where adds[id] != nil && adds[id]?.costBasis == nil {
                        adds[id]?.costBasis = existing.costBasis
                    }
                    result[itemID] = ItemSessionBaseline(sessionDay: priorBaseline.sessionDay,
                                                         quantities: priorBaseline.quantities,
                                                         costBases: priorBaseline.costBases,
                                                         intradayAdds: adds,
                                                         optionKeys: Array(baselineOptionKeys).sorted())
                } else if let prevSync = previous.itemSyncedAt?[itemID],
                          previous.failedItemIDs?.contains(itemID) != true,
                          previousSessionEnd.map({ prevSync >= $0 }) ?? true {
                    let prevPositions = previous.positions.filter { $0.itemID == itemID }
                    let prevQuantities = Dictionary(prevPositions.map { ($0.id, targetQuantity(for: $0)) }, uniquingKeysWith: { _, last in last })
                    let prevCosts = Dictionary(prevPositions.compactMap { position in
                        position.costBasis.flatMap { $0.isFinite ? (position.id, $0) : nil }
                    }, uniquingKeysWith: { _, last in last })
                    let prevOptionKeys = Set(prevPositions.compactMap(optionKey(for:)))
                    let adds = computeAdds(positions: parsed.positions,
                                           baselineQuantities: prevQuantities,
                                           baselineCosts: prevCosts,
                                           baselineOptionKeys: prevOptionKeys,
                                           history: parsed.history,
                                           sessionDay: sessionDay,
                                           tradingStart: tradingStart,
                                           maxDay: maxDay)
                    result[itemID] = ItemSessionBaseline(sessionDay: sessionDay,
                                                         quantities: prevQuantities,
                                                         costBases: prevCosts,
                                                         intradayAdds: adds,
                                                         optionKeys: Array(prevOptionKeys).sorted())
                } else {
                    result[itemID] = ItemSessionBaseline(sessionDay: sessionDay,
                                                         quantities: freshQuantities,
                                                         costBases: freshCosts,
                                                         intradayAdds: [:],
                                                         optionKeys: freshOptionKeys)
                }
            }
        }
        return result.isEmpty ? nil : result
    }

    static func matchedTrades(for position: Position, in history: InvestmentHistory) -> [PlaidClient.Transactions.Transaction] {
        let key = position.id.split(separator: "|", maxSplits: 1).map(String.init)
        guard key.count == 2 else { return [] }
        let accountID = key[0], securityID = key[1]
        let securities = Dictionary((history.securities ?? []).map { ($0.securityId, $0) }, uniquingKeysWith: { _, last in last })
        let targetSymbol = normalize(position.symbol)
        return InvestmentActivity.active(history.transactions).filter { record in
            guard record.accountId == accountID else { return false }
            if record.securityId == securityID { return true }
            guard let option = position.option,
                  let recordSecurityID = record.securityId,
                  let security = securities[recordSecurityID] else { return false }
            return matchesOption(security: security, targetSymbol: targetSymbol, option: option)
        }
    }

    // MARK: Internals

    private struct Lot {
        var quantity: Double
        let unitCost: Double
        let isToday: Bool
        let timing: Timing
    }

    private static func computeAdds(positions: [Position],
                                    baselineQuantities: [String: Double],
                                    baselineCosts: [String: Double],
                                    baselineOptionKeys: Set<String>,
                                    history: InvestmentHistory?,
                                    sessionDay: Date,
                                    tradingStart: Date,
                                    maxDay: Date) -> [String: IntradayAdd] {
        var adds: [String: IntradayAdd] = [:]
        let validHistory = history?.version == 1 ? history : nil
        for position in positions {
            let newQty = targetQuantity(for: position)
            guard newQty.isFinite, newQty != 0 else { continue }
            let priorQty = baselineQuantities[position.id] ?? 0
            let matched = validHistory.map { matchedTrades(for: position, in: $0) } ?? []

            if abs(priorQty) <= 1e-9 {
                // Skip if the same option contract existed under another securityId at session open.
                if let key = optionKey(for: position), baselineOptionKeys.contains(key) {
                    continue
                }
                guard hasNoBlockingHistory(matched, priorQuantity: 0, isOption: position.option != nil,
                                           sessionDay: sessionDay, tradingStart: tradingStart, maxDay: maxDay) else {
                    continue
                }
                adds[position.id] = IntradayAdd(priorQuantity: 0, costBasis: position.costBasis, priorCostBasis: nil)
            } else if priorQty * newQty > 0, abs(newQty) > abs(priorQty) + 1e-6 {
                guard hasNoBlockingHistory(matched, priorQuantity: priorQty, isOption: position.option != nil,
                                           sessionDay: sessionDay, tradingStart: tradingStart, maxDay: maxDay) else {
                    continue
                }
                adds[position.id] = IntradayAdd(priorQuantity: priorQty, costBasis: position.costBasis,
                                                priorCostBasis: baselineCosts[position.id])
            }
        }
        return adds
    }

    private static func normalize(_ ticker: String) -> String {
        ticker.trimmingCharacters(in: CharacterSet(charactersIn: "$ ")).uppercased()
    }

    private static func optionKey(for position: Position) -> String? {
        guard let option = position.option else { return nil }
        let accountKey = position.id.split(separator: "|", maxSplits: 1).first.map(String.init) ?? position.account
        let comps = Calendar.current.dateComponents([.year, .month, .day], from: option.expiration)
        let exp = String(format: "%04d-%02d-%02d", comps.year ?? 0, comps.month ?? 0, comps.day ?? 0)
        let strikeMillis = Int((option.strike * 1000).rounded())
        return "\(accountKey)|\(normalize(position.symbol))|\(option.isCall ? "C" : "P")|\(strikeMillis)|\(exp)"
    }

    private static func matchesOption(security: HoldingsResponse.Security, targetSymbol: String, option: OptionDetail) -> Bool {
        if let contract = security.optionContract,
           let expiration = HoldingsResponse.date(contract.expirationDate) {
            return normalize(contract.underlyingSecurityTicker) == targetSymbol
                && (contract.contractType.lowercased() == "call") == option.isCall
                && abs(contract.strikePrice - option.strike) < 0.001
                && Calendar.current.isDate(expiration, inSameDayAs: option.expiration)
        }
        if let ticker = security.tickerSymbol?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
           let parsed = OptionSymbol(ticker) {
            var utc = Calendar(identifier: .gregorian)
            utc.timeZone = TimeZone(identifier: "UTC")!
            let parsedDay = utc.dateComponents([.year, .month, .day], from: parsed.expiration)
            let targetDay = Calendar.current.dateComponents([.year, .month, .day], from: option.expiration)
            return normalize(parsed.underlying) == targetSymbol
                && parsed.isCall == option.isCall
                && abs(parsed.strike - option.strike) < 0.001
                && parsedDay.year == targetDay.year
                && parsedDay.month == targetDay.month
                && parsedDay.day == targetDay.day
        }
        return false
    }

    private static func isOnOrAfterSession(_ record: PlaidClient.Transactions.Transaction,
                                           sessionDay: Date,
                                           tradingStart: Date,
                                           maxDay: Date) -> Bool? {
        guard let day = PortfolioLedger.transactionDay(record), day <= maxDay else { return nil }
        if let time = PortfolioLedger.timestamp(record) {
            return time >= tradingStart
        }
        return day >= sessionDay
    }

    private static func tradeTiming(_ record: PlaidClient.Transactions.Transaction, session: MarketSession) -> Timing {
        guard let time = PortfolioLedger.timestamp(record) else { return .unknown }
        return time >= session.end ? .extended : .regular
    }

    private static func hasNoBlockingHistory(_ trades: [PlaidClient.Transactions.Transaction],
                                             priorQuantity: Double,
                                             isOption: Bool,
                                             sessionDay: Date,
                                             tradingStart: Date,
                                             maxDay: Date) -> Bool {
        var priorNet = 0.0
        for record in trades {
            guard let isToday = isOnOrAfterSession(record, sessionDay: sessionDay, tradingStart: tradingStart, maxDay: maxDay) else {
                return false
            }
            if isToday {
                if record.type == "buy" || record.type == "sell" { return false }
                if !isOption && (record.type == "transfer" || record.type == "cancel") { return false }
            } else if abs(priorQuantity) <= 1e-9 {
                if record.type == "transfer" || record.type == "cancel" { return false }
                if record.quantity != 0 && (record.type == "buy" || record.type == "sell") {
                    guard record.quantity.isFinite else { return false }
                    priorNet += (record.type == "buy" ? 1.0 : -1.0) * abs(record.quantity)
                }
            }
        }
        // A prior round-trip on the same contract that closed flat before today does not block a fresh intraday buy.
        if abs(priorQuantity) <= 1e-9 && abs(priorNet) > 1e-6 {
            return false
        }
        return true
    }

    private static func resolveFromTrades(position: Position,
                                          target: Double,
                                          trades: [PlaidClient.Transactions.Transaction],
                                          session: MarketSession,
                                          sessionDay: Date,
                                          tradingStart: Date,
                                          maxDay: Date) -> IntradayPositionBasis? {
        guard !trades.isEmpty else { return nil }
        let scales: [Double] = position.option != nil ? [1.0, 0.01] : [1.0]

        let sorted = trades.enumerated().compactMap { offset, record -> (Int, PlaidClient.Transactions.Transaction, Date, Date?, Bool)? in
            guard let day = PortfolioLedger.transactionDay(record),
                  day <= maxDay,
                  record.isoCurrencyCode.map({ $0 == "USD" }) ?? true else { return nil }
            let time = PortfolioLedger.timestamp(record)
            let isToday = time.map { $0 >= tradingStart } ?? (day >= sessionDay)
            return (offset, record, day, time, isToday)
        }
        guard sorted.count == trades.count else { return nil }
        let hasBlockingType = sorted.contains { entry in
            let type = entry.1.type
            return type == "cancel" || type == "transfer"
        }
        let tradeRecords = sorted.filter { ($0.1.type == "buy" || $0.1.type == "sell") && $0.1.quantity != 0 }
        guard !tradeRecords.isEmpty else { return nil }
        let ordered = tradeRecords.sorted { lhs, rhs in
            if lhs.2 != rhs.2 { return lhs.2 < rhs.2 }
            if let lt = lhs.3, let rt = rhs.3, lt != rt { return lt < rt }
            return -lhs.0 < -rhs.0
        }

        // First try exact FIFO reconciliation over the full matched history.
        let tolerance = max(1e-6, abs(target) * 1e-6)
        if !hasBlockingType {
            for scale in scales {
                if let result = fifoSplit(position: position, ordered: ordered, target: target, scale: scale, tolerance: tolerance, session: session) {
                    return result
                }
            }
        }

        // Partial-history fallback: when older lots aren't in the 24-month window, same-direction
        // trades opened today with no closing or transfer activity today are still open under FIFO.
        let todayActivity = sorted.filter(\.4)
        let todayTrades = ordered.filter(\.4)
        guard !todayTrades.isEmpty,
              todayActivity.allSatisfy({ ["buy", "sell", "cash", "fee"].contains($0.1.type) }) else {
            return nil
        }
        let expectedType = target > 0 ? "buy" : "sell"
        guard todayTrades.allSatisfy({ $0.1.type == expectedType }) else { return nil }

        let scale = inferredPartialScale(position: position, target: target, todayTrades: todayTrades.map(\.1))
        guard let scale else { return nil }

        var todayQty = 0.0
        var todayCost = 0.0
        var costValid = true
        var timings = Set<Timing>()
        for (_, record, _, _, _) in todayTrades {
            guard record.quantity.isFinite, record.amount.isFinite,
                  record.type == "buy" ? record.amount >= 0 : record.amount <= 0 else { return nil }
            let size = (record.type == "buy" ? 1.0 : -1.0) * abs(record.quantity) * scale
            todayQty += size
            if record.amount == 0 {
                costValid = false
            } else {
                todayCost += (record.type == "buy" ? 1.0 : -1.0) * abs(record.amount)
            }
            timings.insert(tradeTiming(record, session: session))
        }
        guard abs(todayQty) > 1e-9, abs(todayQty) <= abs(target) + tolerance else { return nil }
        let clampedToday = abs(todayQty - target) <= tolerance ? target : todayQty
        let priorQty = abs(target - clampedToday) <= tolerance ? 0 : target - clampedToday
        let resolvedCost: Double?
        let estimated: Bool
        if costValid && todayCost.isFinite {
            resolvedCost = todayCost
            estimated = false
        } else if priorQty == 0, let fallback = position.costBasis, fallback.isFinite, fallback != 0, (target > 0) == (fallback > 0) {
            resolvedCost = fallback
            estimated = true
        } else {
            resolvedCost = nil
            estimated = false
        }
        return IntradayPositionBasis(priorQuantity: priorQty,
                                     todayQuantity: clampedToday,
                                     todayCost: resolvedCost,
                                     estimated: estimated,
                                     timing: combinedTiming(timings))
    }

    private static func fifoSplit(position: Position,
                                  ordered: [(Int, PlaidClient.Transactions.Transaction, Date, Date?, Bool)],
                                  target: Double,
                                  scale: Double,
                                  tolerance: Double,
                                  session: MarketSession) -> IntradayPositionBasis? {
        var lots: [Lot] = []
        var missingTodayCost = false
        for (_, record, _, _, isToday) in ordered {
            guard record.quantity.isFinite, record.amount.isFinite,
                  record.type == "buy" ? record.amount >= 0 : record.amount <= 0 else { return nil }
            let signedQty = (record.type == "buy" ? 1.0 : -1.0) * abs(record.quantity) * scale
            guard signedQty != 0 else { continue }
            if isToday && record.amount == 0 { missingTodayCost = true }
            let unitCost = abs(record.amount / signedQty)
            guard unitCost.isFinite else { return nil }
            var remaining = signedQty
            while abs(remaining) > 1e-9, let first = lots.first, first.quantity * remaining < 0 {
                let used = min(abs(remaining), abs(first.quantity))
                lots[0].quantity += first.quantity > 0 ? -used : used
                remaining += remaining > 0 ? -used : used
                if abs(lots[0].quantity) <= 1e-9 { lots.removeFirst() }
            }
            if abs(remaining) > 1e-9 {
                lots.append(Lot(quantity: remaining, unitCost: unitCost, isToday: isToday,
                                timing: isToday ? tradeTiming(record, session: session) : .unknown))
            }
        }
        let open = lots.reduce(0) { $0 + $1.quantity }
        guard abs(open - target) <= tolerance else { return nil }
        let todayLots = lots.filter(\.isToday)
        guard !todayLots.isEmpty else { return nil }
        let todayQty = todayLots.reduce(0) { $0 + $1.quantity }
        guard abs(todayQty) > 1e-9 else { return nil }
        let priorQty = lots.filter { !$0.isToday }.reduce(0) { $0 + $1.quantity }
        let cleanPrior = abs(priorQty) <= tolerance ? 0 : priorQty
        let todayCostSum = todayLots.reduce(0) { $0 + $1.quantity * $1.unitCost }
        let resolvedCost: Double?
        let estimated: Bool
        if !missingTodayCost && todayCostSum.isFinite && todayCostSum != 0 {
            resolvedCost = todayCostSum
            estimated = false
        } else if cleanPrior == 0, let fallback = position.costBasis, fallback.isFinite, fallback != 0, (target > 0) == (fallback > 0) {
            resolvedCost = fallback
            estimated = true
        } else {
            resolvedCost = nil
            estimated = false
        }
        return IntradayPositionBasis(priorQuantity: cleanPrior,
                                     todayQuantity: todayQty,
                                     todayCost: resolvedCost,
                                     estimated: estimated,
                                     timing: combinedTiming(Set(todayLots.map(\.timing))))
    }

    private static func inferredPartialScale(position: Position,
                                             target: Double,
                                             todayTrades: [PlaidClient.Transactions.Transaction]) -> Double? {
        guard let option = position.option else { return 1.0 }
        let rawSum = todayTrades.reduce(0) { $0 + abs($1.quantity) }
        let rawAmount = todayTrades.reduce(0) { $0 + abs($1.amount) }
        guard rawSum > 0 else { return nil }
        if let price = position.price, price > 0, rawAmount > 0 {
            let perRawUnit = rawAmount / rawSum
            guard perRawUnit > 0 else { return nil }
            // Options cost ~price * 100 per contract or ~price per share.
            let ratioContract = abs(log((perRawUnit / 100) / price))
            let ratioShare = abs(log(perRawUnit / price))
            if ratioContract < ratioShare && rawSum <= abs(target) + 1e-6 { return 1.0 }
            if ratioShare < ratioContract && rawSum * 0.01 <= abs(target) + 1e-6 { return 0.01 }
        }
        let ratio = abs(position.quantity / option.contracts)
        if abs(ratio - 100) < 0.01, rawSum * 0.01 <= abs(target) + 1e-6 { return 0.01 }
        if abs(ratio - 1) < 0.01, rawSum <= abs(target) + 1e-6 { return 1.0 }
        return nil
    }

    private static func combinedTiming(_ timings: Set<Timing>) -> Timing {
        if timings == [.extended] { return .extended }
        if timings == [.regular] { return .regular }
        return .unknown
    }
}
