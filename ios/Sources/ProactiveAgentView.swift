import SwiftUI

// MARK: - Models

nonisolated struct ProactiveOverviewResponse: Decodable, Sendable {
    let generatedAt: String
    let portfolio: ProactivePortfolioSummary
    let gate: ProactiveGateSection
    let theses: [ProactiveThesis]
    let rotation: ProactiveRotationSection
    let picks: ProactivePicksSection
    let ledger: ProactiveLedgerSection
    var institutions: ProactiveInstitutionsSection? = nil
}

nonisolated struct ProactiveInstitutionsSection: Decodable, Sendable {
    let followed: [ProactiveFollowedInstitution]
    let alerts: [ProactiveInstitutionAlert]
}

nonisolated struct ProactiveFollowedInstitution: Decodable, Identifiable, Sendable {
    var id: String { cik }
    let cik: String
    let name: String
    let lastSeenPeriod: String?
    let lastSeenFiled: String?
    let lastCheckedAt: String?
}

nonisolated struct ProactiveInstitutionAlert: Decodable, Identifiable, Sendable {
    let id: String
    let cik: String
    let managerName: String
    let period: String
    let filedDate: String
    let kind: String
    let symbol: String
    let action: String?
    let changePct: Double?
    let reportedValue: String?
    let summary: String
    let detectedAt: String
}

nonisolated struct ProactivePortfolioSummary: Decodable, Sendable {
    let heldSymbols: [String]
    let watchedSymbols: [String]
    let sectors: [String]
    let holdingsCount: Int
    let watchesCount: Int
}

nonisolated struct ProactiveGateSection: Decodable, Sendable {
    let items: [ProactiveGateItem]
    let benchmark: ProactiveBenchmark
}

nonisolated struct ProactiveGateItem: Decodable, Identifiable, Sendable {
    let id: String
    let storyId: String
    let title: String
    let source: String
    let url: String
    let publishedAt: String
    let scoredAt: String
    let score: Double
    let exposureType: String
    let matchedSymbols: [String]
    let matchedSectors: [String]
    let brainAffinity: Double
    let shouldPing: Bool
    let reason: String
    var userLabel: String?

    /// Keep the actual holding, watch, supplier or sector relationship in the UI, not the scorer's bonuses.
    var displayReason: String {
        PlanFund.readable(in: reason).components(separatedBy: " · ")
            .filter { part in
                !part.hasPrefix("Brain taste ") && !part.hasPrefix("Brain mute ")
                    && part != "No portfolio, watch, or sector exposure"
            }
            .map { Self.cleanSymbolText($0) }
            .joined(separator: " · ")
    }

    /// Prefer real market tickers over raw dot-delimited Plaid/401k fund identifiers.
    var cleanMatchedSymbols: [String] {
        let tickers = matchedSymbols.filter { Self.isCleanTicker($0) }
        if !tickers.isEmpty { return tickers }
        return matchedSymbols.map { Self.formatFundIdentifier($0) }
    }

    private static func isCleanTicker(_ symbol: String) -> Bool {
        let dotCount = symbol.filter { $0 == "." }.count
        return dotCount <= 1 && symbol.count <= 6
    }

    private static func formatFundIdentifier(_ raw: String) -> String {
        guard !isCleanTicker(raw) else { return raw }
        let upper = raw.uppercased()
        if upper.contains("500") && upper.contains("SP") { return "S&P 500" }
        if upper.contains("SMALL") && upper.contains("SP") { return "Small Cap" }
        let tokens = raw.split(separator: ".").map(String.init).filter { $0.count > 1 && !["PL", "CL", "IND", "INDEX"].contains($0.uppercased()) }
        return tokens.prefix(2).joined(separator: " ").capitalized
    }

    private static func cleanSymbolText(_ text: String) -> String {
        let parts = text.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        return parts.map { token in
            let trimmed = token.trimmingCharacters(in: CharacterSet(charactersIn: ",;:"))
            guard trimmed.filter({ $0 == "." }).count >= 2 else { return token }
            return token.replacingOccurrences(of: trimmed, with: formatFundIdentifier(trimmed))
        }.joined(separator: " ")
    }
}

extension ProactiveGateItem {
    /// Real tickers only. Plan-fund codes are not tickers and are named in the reason instead.
    var displaySymbols: [String] { matchedSymbols.filter { !PlanFund.isCode($0) } }
}

/// 401(k) plan funds come through the portfolio import as internal codes such as SP.500.INDEX.PL.CL.D.
nonisolated enum PlanFund {
    private static let names = [
        "SP.500.INDEX.PL.CL.D": "S&P 500 Index Fund",
        "SP.INTL.INDEX.D": "International Index Fund",
        "SP.SMALL.CP.IND.CL.D": "Small Cap Index Fund",
    ]
    private static let pattern = "[A-Z0-9]+(?:\\.[A-Z0-9]+){2,}"

    static func isCode(_ symbol: String) -> Bool { symbol.range(of: "^\(pattern)$", options: .regularExpression) != nil }
    static func name(_ code: String) -> String { names[code] ?? "Plan fund" }
    static func readable(in text: String) -> String {
        var result = text
        while let range = result.range(of: pattern, options: .regularExpression) {
            result.replaceSubrange(range, with: name(String(result[range])))
        }
        return result
    }
}

nonisolated struct ProactiveBenchmark: Decodable, Sendable {
    let totalLabeled: Int
    let useful: Int
    let acted: Int
    let noise: Int
    let signalPrecision: Double?
    let pingPrecision: Double?
}

nonisolated struct ProactiveThesis: Decodable, Identifiable, Sendable {
    var id: String { symbol }
    let symbol: String
    let whyOwn: String
    let whatBreaks: String
    let status: String
    let supportCount: Int
    let threatCount: Int
    let lastScannedAt: String?
    let recentEvidence: [ProactiveThesisEvidence]
}

nonisolated struct ProactiveThesisEvidence: Decodable, Identifiable, Sendable {
    let id: String
    let symbol: String
    let headline: String
    let source: String
    let url: String
    let publishedAt: String
    let stance: String
    let strength: Double
    let summary: String
}

nonisolated struct ProactiveRotationSection: Decodable, Sendable {
    let unreactedCount: Int
    let signals: [ProactiveRotationSignal]
}

nonisolated struct ProactiveRotationSignal: Decodable, Identifiable, Sendable {
    let id: String
    let asOf: String
    let macroTheme: String
    let direction: String
    let sectorEtf: String
    let sectorName: String
    let newsScore: Double
    let etfChangePct: Double?
    let etfStatus: String
    let insiderFlowBias: String
    let institutionalFlowBias: String
    let priceUnreacted: Bool
    let headlineCount: Int
    let sampleHeadlines: [String]
    let summary: String
}

nonisolated struct ProactivePicksSection: Decodable, Sendable {
    let nextDepositDate: String
    let defaultAmountUsd: Double
    let picks: [ProactiveDepositPick]
}

nonisolated struct ProactiveDepositPick: Decodable, Identifiable, Sendable {
    let id: String
    let depositDate: String
    let amountUsd: Double
    let action: String
    let symbol: String
    let trimSymbol: String?
    let thesisCase: String
    let newsCase: String
    var status: String
    let executionNote: String
}

nonisolated struct ProactiveLedgerSection: Decodable, Sendable {
    let summary: ProactiveLedgerSummary
    let entries: [ProactiveLedgerEntry]
}

nonisolated struct ProactiveLedgerSummary: Decodable, Sendable {
    let totalCalls: Int
    let h1W: HorizonScore
    let h4W: HorizonScore
    let h12W: HorizonScore

    enum CodingKeys: String, CodingKey {
        case totalCalls
        case h1W = "h1w"
        case h4W = "h4w"
        case h12W = "h12w"
    }

    nonisolated struct HorizonScore: Decodable, Sendable {
        let settled: Int
        let beatSpy: Int
        let winRate: Double?
        let avgAlphaPct: Double?
    }
}

nonisolated struct ProactiveLedgerEntry: Decodable, Identifiable, Sendable {
    let id: String
    let calledAt: String
    let callType: String
    let symbol: String
    let direction: String
    let rationale: String
    let entryPrice: Double?
    let spyEntryPrice: Double?
    let entryStatus: String
    let target1WDate: String
    let target4WDate: String
    let target12WDate: String
    let alpha1W: Double?
    let alpha4W: Double?
    let alpha12W: Double?
}

// MARK: - API Client

extension NewswireAPI {
    func proactiveOverviewRaw() async throws -> Data {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/overview"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
        return data
    }

    func proactiveOverview() async throws -> ProactiveOverviewResponse {
        let data = try await proactiveOverviewRaw()
        return try Self.decoder().decode(ProactiveOverviewResponse.self, from: data)
    }

    func syncProactiveContext(positions: [[String: Any]], deviceToken: String? = nil) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/context"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: Any] = ["positions": positions]
        if let deviceToken, !deviceToken.isEmpty { payload["device_token"] = deviceToken }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func labelProactiveGate(id: String, label: String) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/gate/\(id)/label"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["label": label])
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func saveProactiveThesis(symbol: String, whyOwn: String, whatBreaks: String) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/theses/\(symbol.uppercased())"), timeoutInterval: 20)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["why_own": whyOwn, "what_breaks": whatBreaks])
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func deleteProactiveThesis(symbol: String) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/theses/\(symbol.uppercased())"), timeoutInterval: 20)
        request.httpMethod = "DELETE"
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func draftProactivePick() async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/picks/draft"), timeoutInterval: 25)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func updateProactivePickStatus(id: String, status: String) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/picks/\(id)/status"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["status": status])
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }

    func syncFollowedInstitutions(_ institutions: [FollowedInstitution]) async throws {
        var request = URLRequest(url: baseURL.appending(path: "v1/proactive/institutions"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload = ["institutions": institutions.map { ["cik": $0.cik, "name": $0.name] }]
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (_, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
    }
}

// MARK: - Store

@Observable final class ProactiveAgentStore {
    static let shared = ProactiveAgentStore()
    var overview: ProactiveOverviewResponse?
    var loading = false
    var error: String?
    var isPreview = false
    @ObservationIgnored private var lastLoadedAt: Date?
    @ObservationIgnored private var didSyncContext = false

    var signalCount: Int {
        overview?.gate.items.filter(\.shouldPing).count ?? 0
    }

    var atRiskThesisCount: Int {
        overview?.theses.filter { $0.status == "at_risk" }.count ?? 0
    }

    var topSignal: ProactiveGateItem? {
        overview?.gate.items.first(where: \.shouldPing) ?? overview?.gate.items.first
    }

    var compactSummary: String {
        guard let overview else {
            return "Portfolio gate, theses, rotation radar & $10 pick"
        }
        var parts: [String] = []
        if atRiskThesisCount > 0 {
            parts.append("\(atRiskThesisCount) thesis at risk")
        }
        if signalCount > 0 {
            parts.append("\(signalCount) portfolio \(signalCount == 1 ? "signal" : "signals")")
        } else if !overview.gate.items.isEmpty {
            parts.append("\(overview.gate.items.count) scored")
        }
        if overview.rotation.unreactedCount > 0 {
            parts.append("\(overview.rotation.unreactedCount) rotation")
        }
        if !overview.picks.nextDepositDate.isEmpty {
            parts.append("Next $10 pick \(overview.picks.nextDepositDate)")
        }
        return parts.isEmpty ? "All quiet across your holdings" : parts.joined(separator: " · ")
    }

    private func restoreIfNeeded() async {
        guard overview == nil else { return }
        let loaded = await Task.detached(priority: .utility) {
            DiskCache.load(namespace: "proactive", key: "overview", as: ProactiveOverviewResponse.self, decoder: NewswireAPI.decoder())
        }.value
        if let loaded, overview == nil {
            overview = loaded.value
            lastLoadedAt = loaded.fetchedAt
        }
    }

    func ensureLoaded() async {
        await restoreIfNeeded()
        let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 300 : 15 * 60
        if let lastLoadedAt, Date().timeIntervalSince(lastLoadedAt) < ttl, overview != nil { return }
        guard !loading else { return }
        let shouldSync = !didSyncContext
        didSyncContext = true
        await refresh(syncPositions: shouldSync)
    }

    private func api() throws -> NewswireAPI {
        guard let baseURL = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { throw WireError.configuration }
        return NewswireAPI(baseURL: baseURL)
    }

    @ObservationIgnored private var inFlight: Task<Void, Never>?

    func refresh(syncPositions: Bool = false) async {
        #if DEBUG
        if CommandLine.arguments.contains("-proactiveAgentPreview") {
            isPreview = true
            overview = Self.previewData
            return
        }
        #endif
        if !syncPositions, let existing = inFlight { await existing.value; return }
        let task = Task {
            await restoreIfNeeded()
            loading = true
            defer { loading = false }
            do {
                let client = try api()
                if syncPositions {
                    UserDefaults.standard.set(true, forKey: "proactiveAgentEnabled")
                    let positions = Self.plaidContextPayload()
                    let deviceToken = UserDefaults.standard.string(forKey: "pushDevice")
                    let followed = FollowedInstitutionStore.shared.institutions
                    let ctx = Task { @MainActor in
                        if !positions.isEmpty { try? await client.syncProactiveContext(positions: positions, deviceToken: deviceToken) }
                    }
                    let inst = Task { @MainActor in
                        try? await client.syncFollowedInstitutions(followed)
                    }
                    _ = await (ctx.value, inst.value)
                }
                let raw = try await client.proactiveOverviewRaw()
                let decoded = try await Task.detached(priority: .userInitiated) {
                    try NewswireAPI.decoder().decode(ProactiveOverviewResponse.self, from: raw)
                }.value
                guard !Task.isCancelled else { return }
                overview = decoded
                lastLoadedAt = Date()
                error = nil
                DiskCache.save(namespace: "proactive", key: "overview", payload: raw)
            } catch is CancellationError {
                return
            } catch {
                self.error = error.localizedDescription
            }
        }
        inFlight = task
        await task.value
        if inFlight == task { inFlight = nil }
    }

    func label(gateID: String, value: String) async {
        if isPreview {
            guard let current = overview else { return }
            let updatedItems = current.gate.items.map { item -> ProactiveGateItem in
                var copy = item
                if copy.id == gateID { copy.userLabel = value }
                return copy
            }
            overview = ProactiveOverviewResponse(
                generatedAt: current.generatedAt,
                portfolio: current.portfolio,
                gate: ProactiveGateSection(items: updatedItems, benchmark: current.gate.benchmark),
                theses: current.theses,
                rotation: current.rotation,
                picks: current.picks,
                ledger: current.ledger,
                institutions: current.institutions
            )
            return
        }
        do {
            try await api().labelProactiveGate(id: gateID, label: value)
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func saveThesis(symbol: String, whyOwn: String, whatBreaks: String) async {
        do {
            try await api().saveProactiveThesis(symbol: symbol, whyOwn: whyOwn, whatBreaks: whatBreaks)
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func deleteThesis(symbol: String) async {
        do {
            try await api().deleteProactiveThesis(symbol: symbol)
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func draftPick() async {
        do {
            try await api().draftProactivePick()
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func setPickStatus(id: String, status: String) async {
        do {
            try await api().updateProactivePickStatus(id: id, status: status)
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    static func plaidContextPayload() -> [[String: Any]] {
        let store = PortfolioStore.shared
        let sandboxItems = Set(store.items.filter { $0.environment != .production }.map(\.id))
        let realPositions = store.snapshot.positions.filter { !sandboxItems.contains($0.itemID) && $0.quantity != 0 }
        var bySymbol: [String: (shares: Double, value: Double)] = [:]
        for pos in realPositions {
            let sym = pos.symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            guard !sym.isEmpty else { continue }
            var entry = bySymbol[sym] ?? (0, 0)
            entry.shares += pos.quantity
            entry.value += max(0, pos.value ?? 0)
            bySymbol[sym] = entry
        }
        let totalValue = bySymbol.values.reduce(0) { $0 + $1.value }
        let observedAt = store.snapshot.updated?.ISO8601Format()
        return bySymbol.map { sym, entry in
            var row: [String: Any] = ["symbol": sym, "shares": entry.shares, "source": "plaid"]
            if let observedAt { row["observed_at"] = observedAt }
            if entry.value > 0 {
                row["market_value"] = entry.value
                if totalValue > 0 { row["weight"] = entry.value / totalValue }
            }
            return row
        }
    }

    static var previewData: ProactiveOverviewResponse {
        ProactiveOverviewResponse(
            generatedAt: "2026-12-06T14:20:00Z",
            portfolio: ProactivePortfolioSummary(
                heldSymbols: ["NVDA", "HOOD", "VOO", "MSFT"],
                watchedSymbols: ["PLTR", "AMD"],
                sectors: ["XLK", "XLF"],
                holdingsCount: 4,
                watchesCount: 2
            ),
            gate: ProactiveGateSection(
                items: [
                    ProactiveGateItem(
                        id: "gate_1", storyId: "s1",
                        title: "TSMC 2nm packaging yields jump ahead of Blackwell Ultra ramp",
                        source: "Reuters", url: "https://example.com/tsmc",
                        publishedAt: "2026-12-06T13:55:00Z", scoredAt: "2026-12-06T14:00:00Z",
                        score: 84, exposureType: "supplier",
                        matchedSymbols: ["TSM", "NVDA"], matchedSectors: ["XLK"],
                        brainAffinity: 12, shouldPing: true,
                        reason: "Supplier link: TSM -> NVDA · Brain taste +12",
                        userLabel: nil
                    ),
                    ProactiveGateItem(
                        id: "gate_2", storyId: "s2",
                        title: "Robinhood expands overnight index options and retirement match",
                        source: "Bloomberg", url: "https://example.com/hood",
                        publishedAt: "2026-12-06T13:10:00Z", scoredAt: "2026-12-06T13:15:00Z",
                        score: 79, exposureType: "direct",
                        matchedSymbols: ["HOOD"], matchedSectors: ["XLF"],
                        brainAffinity: 5, shouldPing: true,
                        reason: "Direct holding: HOOD · Brain taste +5",
                        userLabel: "useful"
                    ),
                ],
                benchmark: ProactiveBenchmark(totalLabeled: 18, useful: 11, acted: 4, noise: 3, signalPrecision: 0.833, pingPrecision: 0.857)
            ),
            theses: [
                ProactiveThesis(
                    symbol: "NVDA",
                    whyOwn: "Datacenter GPU & CUDA moat driving hyperscaler AI capex.",
                    whatBreaks: "Hyperscaler capex pause, export ban expansion, or margin drop below 70%.",
                    status: "at_risk",
                    supportCount: 3, threatCount: 2,
                    lastScannedAt: "2026-12-06T14:00:00Z",
                    recentEvidence: [
                        ProactiveThesisEvidence(
                            id: "ev_1", symbol: "NVDA",
                            headline: "Commerce Dept weighs tighter AI chip export thresholds for 2027",
                            source: "WSJ", url: "https://example.com/nvda-export",
                            publishedAt: "2026-12-06T12:40:00Z", stance: "threatens", strength: 0.82,
                            summary: "Matches thesis risk terms (export, ban)"
                        ),
                    ]
                ),
                ProactiveThesis(
                    symbol: "HOOD",
                    whyOwn: "Retail trading velocity + Gold subscription operating leverage.",
                    whatBreaks: "Net deposit outflows or regulatory PFOF restrictions.",
                    status: "intact",
                    supportCount: 4, threatCount: 0,
                    lastScannedAt: "2026-12-06T14:00:00Z",
                    recentEvidence: []
                ),
            ],
            rotation: ProactiveRotationSection(
                unreactedCount: 1,
                signals: [
                    ProactiveRotationSignal(
                        id: "rot_1", asOf: "2026-12-06T13:50:00Z",
                        macroTheme: "oil", direction: "bullish",
                        sectorEtf: "XLE", sectorName: "Energy",
                        newsScore: 81, etfChangePct: 0.14, etfStatus: "fresh",
                        insiderFlowBias: "buying", institutionalFlowBias: "accumulating",
                        priceUnreacted: true, headlineCount: 3,
                        sampleHeadlines: ["OPEC weighs deeper Q1 crude cut as Gulf shipping tightens"],
                        summary: "Higher crude prices directly lift energy producer cash flows. XLE is +0.14% (price has not reacted yet). Finviz flows: insiders buying, institutions accumulating."
                    ),
                    ProactiveRotationSignal(
                        id: "rot_2", asOf: "2026-12-06T13:20:00Z",
                        macroTheme: "rates", direction: "bullish",
                        sectorEtf: "XLF", sectorName: "Financials",
                        newsScore: 64, etfChangePct: 0.88, etfStatus: "fresh",
                        insiderFlowBias: "neutral", institutionalFlowBias: "accumulating",
                        priceUnreacted: false, headlineCount: 2,
                        sampleHeadlines: ["10-year yield climbs after resilient services PMI"],
                        summary: "Higher yields support bank net interest margins. XLF is +0.88%."
                    ),
                ]
            ),
            picks: ProactivePicksSection(
                nextDepositDate: "2026-12-15",
                defaultAmountUsd: 10,
                picks: [
                    ProactiveDepositPick(
                        id: "pick_1", depositDate: "2026-12-15", amountUsd: 10,
                        action: "rebalance", symbol: "HOOD", trimSymbol: "NVDA",
                        thesisCase: "Trim NVDA (export threshold risk) and deploy $10.00 into HOOD where thesis remains intact.",
                        newsCase: "Driven by Robinhood overnight index options expansion and constructive Financials rate tailwind.",
                        status: "draft",
                        executionNote: "Place manually in Robinhood"
                    ),
                ]
            ),
            ledger: ProactiveLedgerSection(
                summary: ProactiveLedgerSummary(
                    totalCalls: 9,
                    h1W: .init(settled: 6, beatSpy: 5, winRate: 0.833, avgAlphaPct: 2.14),
                    h4W: .init(settled: 3, beatSpy: 2, winRate: 0.667, avgAlphaPct: 4.05),
                    h12W: .init(settled: 1, beatSpy: 1, winRate: 1.0, avgAlphaPct: 6.40)
                ),
                entries: [
                    ProactiveLedgerEntry(
                        id: "call_1", calledAt: "2026-12-01T14:30:00Z", callType: "deposit_pick",
                        symbol: "HOOD", direction: "long",
                        rationale: "Buy HOOD ($10.00): Gold subscriber momentum + options volume.",
                        entryPrice: 36.40, spyEntryPrice: 604.20, entryStatus: "valid",
                        target1WDate: "2026-12-08", target4WDate: "2026-12-30", target12WDate: "2027-02-26",
                        alpha1W: 0.034, alpha4W: nil, alpha12W: nil
                    ),
                ]
            ),
            institutions: ProactiveInstitutionsSection(
                followed: [
                    ProactiveFollowedInstitution(cik: "0001067983", name: "Berkshire Hathaway", lastSeenPeriod: "2026-09-30", lastSeenFiled: "2026-11-14", lastCheckedAt: "2026-12-06T12:00:00Z"),
                ],
                alerts: []
            )
        )
    }
}

// MARK: - Main View

enum ProactiveSectionTab: String, CaseIterable, Identifiable {
    case gate = "Headlines"
    case theses = "Theses"
    case institutions = "13F"
    case rotation = "Rotation"
    case pick = "Deposit ideas"
    case ledger = "Track record"

    var id: String { rawValue }
}

struct ProactiveAgentView: View {
    @State private var store = ProactiveAgentStore.shared
    @State private var selectedTab: ProactiveSectionTab = .gate
    @State private var onlyPings = false
    @State private var editingThesis: ProactiveThesis?
    @State private var deletingThesisSymbol: String?
    @State private var addingThesis = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                if store.isPreview {
                    Text("Sample data").font(.footnote).foregroundStyle(.secondary)
                }
                if let overview = store.overview {
                    headerSummary(overview)
                }
                sectionPicker
                if let error = store.error {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                }
                if let overview = store.overview {
                    switch selectedTab {
                    case .gate: gateSection(overview.gate)
                    case .theses: thesesSection(overview.theses, heldSymbols: overview.portfolio.heldSymbols)
                    case .institutions: institutionsSection(overview.institutions)
                    case .rotation: rotationSection(overview.rotation)
                    case .pick: pickSection(overview.picks)
                    case .ledger: ledgerSection(overview.ledger)
                    }
                } else if store.loading {
                    ProgressView("Loading portfolio updates…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 40)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 28)
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .navigationTitle("Proactive Agent")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refresh(syncPositions: true) }
        .task { await store.ensureLoaded() }
        .confirmationDialog("Delete holding thesis?", isPresented: Binding(get: { deletingThesisSymbol != nil }, set: { if !$0 { deletingThesisSymbol = nil } }), titleVisibility: .visible) {
            if let sym = deletingThesisSymbol {
                Button("Delete \(sym) thesis", role: .destructive) {
                    deletingThesisSymbol = nil
                    Task { await store.deleteThesis(symbol: sym) }
                }
            }
            Button("Cancel", role: .cancel) { deletingThesisSymbol = nil }
        }
        .sheet(isPresented: $addingThesis) {
            ThesisEditorSheet(
                initialSymbol: store.overview?.portfolio.heldSymbols.first ?? "",
                suggestedSymbols: store.overview?.portfolio.heldSymbols ?? [],
                whyOwn: "",
                whatBreaks: ""
            ) { sym, why, breaks in
                await store.saveThesis(symbol: sym, whyOwn: why, whatBreaks: breaks)
            }
        }
        .sheet(item: $editingThesis) { thesis in
            ThesisEditorSheet(
                initialSymbol: thesis.symbol,
                suggestedSymbols: [thesis.symbol],
                whyOwn: thesis.whyOwn,
                whatBreaks: thesis.whatBreaks,
                lockedSymbol: true
            ) { sym, why, breaks in
                await store.saveThesis(symbol: sym, whyOwn: why, whatBreaks: breaks)
            }
        }
    }

    private func openInApp(storyID: String? = nil, urlString: String, title: String) {
        let fallbackURL = URL(string: urlString)
        Task { @MainActor in
            if AppNavigator.shared.tab != .today {
                AppNavigator.shared.select(.today)
                await Task.yield()
            }
            await FeedStore.shared.open(storyID: storyID, feed: .wire, fallback: fallbackURL, fallbackTitle: title)
        }
    }

    private func shortStamp(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = fmt.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        return date?.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }

    // MARK: 13F Filers

    @ViewBuilder
    private func institutionsSection(_ section: ProactiveInstitutionsSection?) -> some View {
        let followed = section?.followed ?? []
        let alerts = section?.alerts ?? []
        VStack(alignment: .leading, spacing: 14) {
            if alerts.isEmpty {
                ContentUnavailableView(
                    "No filing alerts yet",
                    systemImage: "building.2",
                    description: Text(followed.isEmpty
                        ? "Follow 13F managers from the Markets search tab to get notified when they file new quarterly holdings or move on stocks you own."
                        : "Watching \(followed.count) followed \(followed.count == 1 ? "manager" : "managers") for new SEC Form 13F filings and portfolio overlaps.")
                )
                .frame(maxWidth: .infinity)
                .padding(.vertical, 16)
            } else {
                ForEach(alerts) { alert in
                    Button {
                        if let encoded = "data:sec/institutions?manager=\(alert.cik)".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
                           let link = URL(string: "newswire://data?token=\(encoded)") {
                            openURL(link)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Image(systemName: alert.kind == "portfolio_overlap" ? "briefcase.fill" : "building.2.fill")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(alert.kind == "portfolio_overlap" ? .orange : .indigo)
                                Text(alert.kind == "portfolio_overlap" ? "Portfolio Overlap · \(alert.symbol)" : alert.managerName)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Text(alert.filedDate)
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.tertiary)
                            }
                            Text(alert.summary)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.leading)
                            Text("Positions as of \(alert.period) · SEC Form 13F")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                    }
                    .buttonStyle(.plain)
                }
            }

            if !followed.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Followed managers")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 4)
                    ForEach(followed) { inst in
                        Button {
                            if let encoded = "data:sec/institutions?manager=\(inst.cik)".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
                               let link = URL(string: "newswire://data?token=\(encoded)") {
                                openURL(link)
                            }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(inst.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text(inst.lastSeenPeriod.map { "Latest: \($0) (filed \(inst.lastSeenFiled ?? "—"))" } ?? "Waiting for next 13F check")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(12)
                            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    // MARK: Header

    private func headerSummary(_ overview: ProactiveOverviewResponse) -> some View {
        let atRisk = overview.theses.filter { $0.status == "at_risk" }.count
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text("\(overview.portfolio.holdingsCount) holdings · \(overview.portfolio.watchesCount) watched")
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
                if let stamp = shortStamp(overview.generatedAt) {
                    Text("Updated \(stamp)")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
            }
            if atRisk > 0 {
                Label(atRisk == 1 ? "1 thesis at risk" : "\(atRisk) theses at risk", systemImage: "exclamationmark.triangle")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.orange)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var sectionPicker: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(ProactiveSectionTab.allCases) { tab in
                    Button {
                        selectedTab = tab
                    } label: {
                        Text(tab.rawValue)
                            .font(.subheadline.weight(selectedTab == tab ? .semibold : .regular))
                            .padding(.horizontal, 13)
                            .padding(.vertical, 7)
                            .background(
                                selectedTab == tab ? Color.accentColor : Color(.secondarySystemBackground),
                                in: Capsule()
                            )
                            .foregroundStyle(selectedTab == tab ? .white : .primary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selectedTab == tab ? .isSelected : [])
                }
            }
        }
    }

    // MARK: 1. Portfolio-Aware Gate

    private func gateSection(_ gate: ProactiveGateSection) -> some View {
        let visibleItems = onlyPings ? gate.items.filter(\.shouldPing) : gate.items
        return VStack(alignment: .leading, spacing: 12) {
            Toggle("High-priority alerts only", isOn: $onlyPings)
                .font(.subheadline)
            if gate.benchmark.totalLabeled > 0 {
                DisclosureGroup("Feedback") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(gate.benchmark.totalLabeled) rated · \(gate.benchmark.useful) useful · \(gate.benchmark.acted) acted on · \(gate.benchmark.noise) noise")
                        if let precision = gate.benchmark.signalPrecision {
                            Text("\(Int((precision * 100).rounded()))% signal precision" + (gate.benchmark.pingPrecision.map { " · \(Int(($0 * 100).rounded()))% alert precision" } ?? ""))
                        }
                    }
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 6)
                }
                .font(.subheadline)
            }

            if visibleItems.isEmpty {
                ContentUnavailableView(onlyPings ? "No high-priority alerts yet" : "No matching headlines yet", systemImage: "newspaper",
                                       description: Text("Check back for coverage of your holdings and watchlist."))
            } else {
                ForEach(visibleItems) { item in
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            openInApp(storyID: item.storyId, urlString: item.url, title: item.title)
                        } label: {
                            Text(item.title)
                                .font(.headline)
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.plain)
                        Text([item.source, shortStamp(item.publishedAt)].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        let reason = item.displayReason
                        if !reason.isEmpty {
                            Text(reason).font(.subheadline).foregroundStyle(.secondary)
                        }
                        HStack(spacing: 8) {
                            labelButton(item: item, value: "useful", title: "Useful", icon: "hand.thumbsup")
                            labelButton(item: item, value: "acted", title: "Acted", icon: "checkmark.circle")
                            labelButton(item: item, value: "noise", title: "Noise", icon: "hand.thumbsdown")
                        }
                        .padding(.top, 2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
                    if item.id != visibleItems.last?.id { Divider() }
                }
            }
        }
    }

    private func labelButton(item: ProactiveGateItem, value: String, title: String, icon: String) -> some View {
        let active = item.userLabel == value
        return Button {
            Task { await store.label(gateID: item.id, value: value) }
        } label: {
            Label(title, systemImage: icon)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(active ? Color.accentColor.opacity(0.2) : Color(.tertiarySystemBackground), in: Capsule())
                .foregroundStyle(active ? Color.accentColor : Color.primary)
        }
        .buttonStyle(.plain)
    }

    // MARK: 2. Thesis Watch

    private func thesesSection(_ theses: [ProactiveThesis], heldSymbols: [String]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("One line per holding").font(.subheadline.weight(.semibold))
                Spacer()
                Button { addingThesis = true } label: {
                    Label("Add thesis", systemImage: "plus")
                        .font(.subheadline.weight(.medium))
                }
            }
            if theses.isEmpty {
                ContentUnavailableView("No holding theses yet", systemImage: "doc.text.magnifyingglass",
                                       description: Text("Write why you own each position and what would break it. The agent scans the archive and pings when a thesis is at risk."))
            } else {
                ForEach(theses) { thesis in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(thesis.symbol).font(.headline.monospaced())
                            statusBadge(thesis.status)
                            Spacer()
                            Text("+\(thesis.supportCount) / -\(thesis.threatCount)")
                                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            Button { editingThesis = thesis } label: {
                                Image(systemName: "pencil").font(.caption)
                            }
                            Button(role: .destructive) { deletingThesisSymbol = thesis.symbol } label: {
                                Image(systemName: "trash").font(.caption)
                            }
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Why own").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            Text(thesis.whyOwn).font(.subheadline)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("What breaks it").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            Text(thesis.whatBreaks).font(.subheadline)
                        }
                        if !thesis.recentEvidence.isEmpty {
                            Divider()
                            ForEach(thesis.recentEvidence.prefix(2)) { ev in
                                Button {
                                    openInApp(urlString: ev.url, title: ev.headline)
                                } label: {
                                    HStack(alignment: .top, spacing: 6) {
                                        Image(systemName: ev.stance == "threatens" ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                                            .font(.caption)
                                            .foregroundStyle(ev.stance == "threatens" ? .red : .green)
                                            .padding(.top, 2)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(ev.headline).font(.caption.weight(.medium)).foregroundStyle(.primary).multilineTextAlignment(.leading)
                                            Text([ev.source, shortStamp(ev.publishedAt), ev.summary].compactMap { $0 }.joined(separator: " · "))
                                                .font(.caption2).foregroundStyle(.secondary).multilineTextAlignment(.leading)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(13)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                }
            }
        }
    }

    private func statusBadge(_ status: String) -> some View {
        let color: Color = status == "at_risk" ? .red : status == "watch" ? .orange : .green
        let label = status == "at_risk" ? "At Risk" : status == "watch" ? "Watch" : "Intact"
        return Text(label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(color.opacity(0.16), in: Capsule())
            .foregroundStyle(color)
    }

    // MARK: 3. Rotation Radar

    private func rotationSection(_ rotation: ProactiveRotationSection) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if rotation.signals.isEmpty {
                ContentUnavailableView("No active rotation signals", systemImage: "arrow.triangle.2.circlepath",
                                       description: Text("Macro news across rates, dollar, oil, and crypto rules will map into sector ETF moves and flow data here."))
            } else {
                ForEach(rotation.signals) { sig in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Text(sig.sectorEtf).font(.headline.monospaced())
                            Text(sig.sectorName).font(.subheadline).foregroundStyle(.secondary)
                            Spacer()
                            if sig.priceUnreacted {
                                Text("Price Unreacted")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 8).padding(.vertical, 3)
                                    .background(.orange.opacity(0.18), in: Capsule())
                                    .foregroundStyle(.orange)
                            }
                        }
                        HStack(spacing: 10) {
                            Label(sig.macroTheme.replacingOccurrences(of: "_", with: " ").capitalized,
                                  systemImage: sig.direction == "bullish" ? "arrow.up.right" : "arrow.down.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(sig.direction == "bullish" ? .green : .red)
                            if let chg = sig.etfChangePct {
                                Text(String(format: "%@%.2f%% (%@)", chg >= 0 ? "+" : "", chg, sig.etfStatus))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            } else {
                                Text("ETF \(sig.etfStatus)").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Text(sig.summary).font(.subheadline)
                        HStack(spacing: 10) {
                            Text("Insiders: \(sig.insiderFlowBias.capitalized)").font(.caption2).foregroundStyle(.secondary)
                            Text("Institutions: \(sig.institutionalFlowBias.capitalized)").font(.caption2).foregroundStyle(.secondary)
                            Spacer()
                            if let stamp = shortStamp(sig.asOf) {
                                Text(stamp).font(.caption2).foregroundStyle(.tertiary)
                            }
                        }
                    }
                    .padding(13)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                }
            }
        }
    }

    // MARK: 4. 1st and 15th Pick

    private func pickSection(_ picks: ProactivePicksSection) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Next $10 deposit: \(picks.nextDepositDate)").font(.subheadline.weight(.semibold))
                    Text("Drafts one buy or rebalance · place manually in your brokerage").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Draft") {
                    Task { await store.draftPick() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .padding(12)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))

            if picks.picks.isEmpty {
                ContentUnavailableView("No drafted pick yet", systemImage: "calendar.badge.plus",
                                       description: Text("Tap Draft to generate the next 1st or 15th $10 call from your holdings, theses, and rotation signals."))
            } else {
                ForEach(picks.picks) { pick in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("\(pick.action.uppercased()) \(pick.symbol)")
                                .font(.headline.monospaced())
                            if let trim = pick.trimSymbol {
                                Text("from \(trim)").font(.subheadline).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(String(format: "$%.2f", pick.amountUsd))
                                .font(.headline.monospacedDigit())
                        }
                        Text("\(pick.depositDate) · \(pick.executionNote)")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(pick.newsCase).font(.subheadline)
                        Text(pick.thesisCase).font(.caption).foregroundStyle(.secondary)
                        HStack(spacing: 10) {
                            Button {
                                Task { await store.setPickStatus(id: pick.id, status: "placed") }
                            } label: {
                                Label(pick.status == "placed" ? "Marked Placed" : "Mark Placed", systemImage: "checkmark.circle")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .tint(pick.status == "placed" ? .green : .accentColor)

                            Button {
                                Task { await store.setPickStatus(id: pick.id, status: "skipped") }
                            } label: {
                                Text(pick.status == "skipped" ? "Skipped" : "Skip")
                                    .font(.caption)
                            }
                            .buttonStyle(.bordered)
                            .tint(.secondary)
                        }
                        .padding(.top, 2)
                    }
                    .padding(13)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                }
            }
        }
    }

    // MARK: 5. Paper Ledger

    private func ledgerSection(_ ledger: ProactiveLedgerSection) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                horizonCard(title: "1W vs SPY", score: ledger.summary.h1W)
                horizonCard(title: "4W vs SPY", score: ledger.summary.h4W)
                horizonCard(title: "12W vs SPY", score: ledger.summary.h12W)
            }
            if ledger.entries.isEmpty {
                ContentUnavailableView("No paper calls logged yet", systemImage: "list.bullet.clipboard",
                                       description: Text("Every call made by the proactive agent is logged with a timestamp and scored against SPY at 1, 4, and 12 weeks."))
            } else {
                ForEach(ledger.entries) { entry in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("\(entry.direction.uppercased()) \(entry.symbol)").font(.subheadline.weight(.semibold).monospaced())
                            Text(entry.callType.replacingOccurrences(of: "_", with: " "))
                                .font(.caption2).foregroundStyle(.secondary)
                            Spacer()
                            if let p = entry.entryPrice {
                                Text(String(format: "$%.2f", p)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            } else {
                                Text(entry.entryStatus).font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        if let stamp = shortStamp(entry.calledAt) {
                            Text("Called \(stamp)")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        Text(entry.rationale).font(.caption).foregroundStyle(.secondary)
                        HStack(spacing: 12) {
                            alphaLabel("1W", alpha: entry.alpha1W, target: entry.target1WDate)
                            alphaLabel("4W", alpha: entry.alpha4W, target: entry.target4WDate)
                            alphaLabel("12W", alpha: entry.alpha12W, target: entry.target12WDate)
                        }
                        .padding(.top, 2)
                    }
                    .padding(12)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                }
            }
        }
    }

    private func horizonCard(title: String, score: ProactiveLedgerSummary.HorizonScore) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            if let alpha = score.avgAlphaPct {
                Text(String(format: "%@%.2f%%", alpha >= 0 ? "+" : "", alpha))
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(alpha >= 0 ? .green : .red)
            } else {
                Text("—").font(.headline).foregroundStyle(.secondary)
            }
            if let wr = score.winRate {
                Text("\(Int((wr * 100).rounded()))% (\(score.settled))").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
            } else {
                Text("Pending").font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    }

    private func alphaLabel(_ label: String, alpha: Double?, target: String) -> some View {
        Group {
            if let alpha {
                let pct = alpha * 100
                Text(String(format: "%@ %@%.1f%%", label, pct >= 0 ? "+" : "", pct))
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(pct >= 0 ? .green : .red)
            } else {
                Text("\(label) \(target.suffix(5))")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: - Thesis Editor Sheet

private struct ThesisEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var symbol: String
    let suggestedSymbols: [String]
    @State var whyOwn: String
    @State var whatBreaks: String
    var lockedSymbol = false
    let onSave: (String, String, String) async -> Void

    init(initialSymbol: String, suggestedSymbols: [String], whyOwn: String, whatBreaks: String, lockedSymbol: Bool = false, onSave: @escaping (String, String, String) async -> Void) {
        _symbol = State(initialValue: initialSymbol)
        self.suggestedSymbols = suggestedSymbols
        _whyOwn = State(initialValue: whyOwn)
        _whatBreaks = State(initialValue: whatBreaks)
        self.lockedSymbol = lockedSymbol
        self.onSave = onSave
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Holding") {
                    TextField("Ticker (e.g. NVDA)", text: $symbol)
                        .textInputAutocapitalization(.characters)
                        .disabled(lockedSymbol)
                    if !lockedSymbol && !suggestedSymbols.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(suggestedSymbols, id: \.self) { sym in
                                    Button(sym) { symbol = sym }
                                        .buttonStyle(.bordered)
                                        .controlSize(.mini)
                                }
                            }
                        }
                    }
                }
                Section("Why you own it (one line)") {
                    TextField("Core moat, growth driver, or role in portfolio", text: $whyOwn, axis: .vertical)
                        .lineLimit(2...4)
                }
                Section("What would break it (one line)") {
                    TextField("Specific risk, metric, or catalyst that invalidates the thesis", text: $whatBreaks, axis: .vertical)
                        .lineLimit(2...4)
                }
            }
            .navigationTitle(lockedSymbol ? "Edit \(symbol)" : "New Thesis")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            await onSave(symbol.trimmingCharacters(in: .whitespacesAndNewlines),
                                         whyOwn.trimmingCharacters(in: .whitespacesAndNewlines),
                                         whatBreaks.trimmingCharacters(in: .whitespacesAndNewlines))
                            dismiss()
                        }
                    }
                    .disabled(symbol.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                              || whyOwn.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                              || whatBreaks.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

struct ProactiveAgentRoute: Hashable {}

struct ProactiveAgentStripRow: View {
    @State private var store = ProactiveAgentStore.shared
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "shield.lefthalf.filled")
                    .font(.caption)
                    .foregroundStyle(store.atRiskThesisCount > 0 ? Color.orange : Color.wireAccent)
                    .accessibilityHidden(true)
                Text("Proactive")
                    .font(.footnote.weight(.bold))
                    .foregroundStyle(.secondary)
                if store.signalCount > 0 {
                    Text("·").foregroundStyle(.tertiary)
                    Text("\(store.signalCount) \(store.signalCount == 1 ? "signal" : "signals")")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            if let top = store.topSignal {
                Text(top.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                HStack(spacing: 6) {
                    if !top.cleanMatchedSymbols.isEmpty {
                        Text(top.cleanMatchedSymbols.prefix(3).joined(separator: " · "))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    let reason = top.displayReason
                    if !reason.isEmpty {
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            } else {
                Text(store.compactSummary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .task(id: phase == .active) {
            guard phase == .active else { return }
            await store.ensureLoaded()
        }
    }
}
