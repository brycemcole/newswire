import Charts
import SwiftUI

struct TradingDeskRoute: Hashable {
    var symbol: String? = nil
}

// MARK: - API Models (/v1/trading/*)

nonisolated struct TradingFactorItem: Decodable, Identifiable, Sendable {
    var id: String { name }
    let name: String
    let label: String
    let score: Double?
    let weight: Double
    let contribution: Double
    let detail: String
}

nonisolated struct TradingPrediction: Decodable, Identifiable, Sendable {
    let id: String
    let symbol: String
    let horizon: String
    let decisionAt: String
    let targetSession: String
    let baselinePrice: Double?
    let baselineDate: String?
    let baselineObservedAt: String?
    let dataStatus: String
    let action: String
    let probUp: Double?
    let expectedReturnPct: Double?
    let q10Pct: Double?
    let q50Pct: Double?
    let q90Pct: Double?
    let confidence: Double?
    let annualizedVolPct: Double?
    let atrPct: Double?
    let stopLossPrice: Double?
    let takeProfitPrice: Double?
    let suggestedPositionPct: Double
    let factors: [TradingFactorItem]
    let coverageRatio: Double
    let rationale: String
}

nonisolated struct TradingSignalsResponse: Decodable, Sendable {
    let asOf: String
    let horizon: String
    let scanned: Int
    let settledCount: Int?
    let avgBrier: Double?
    let signals: [TradingPrediction]
}

nonisolated struct TradingBacktestPoint: Decodable, Identifiable, Sendable {
    var id: String { date }
    let date: String
    let equity: Double
    let benchmarkEquity: Double
    let drawdownPct: Double
}

nonisolated struct TradingBacktestTrade: Decodable, Identifiable, Sendable {
    var id: String { "\(entryDate)-\(exitDate)-\(side)-\(entryPrice)" }
    let entryDate: String
    let exitDate: String
    let side: String
    let shares: Double
    let entryPrice: Double
    let exitPrice: Double
    let exitReason: String
    let pnlUsd: Double
    let returnPct: Double
    let probUpAtEntry: Double
}

nonisolated struct TradingBacktestStats: Decodable, Sendable {
    let evaluated: Int
    let directionalCalls: Int
    let directionalHitRatePct: Double?
    let brierScore: Double?
    let alwaysUpBrierScore: Double?
}

nonisolated struct TradingBacktestResponse: Decodable, Sendable {
    let symbol: String
    let horizon: String
    let startDate: String
    let endDate: String
    let sessionsEvaluated: Int
    let initialCapitalUsd: Double
    let finalEquityUsd: Double
    let totalReturnPct: Double
    let buyAndHoldReturnPct: Double
    let excessReturnPct: Double
    let cagrPct: Double
    let sharpeRatio: Double
    let sortinoRatio: Double
    let maxDrawdownPct: Double
    let totalTrades: Int
    let winRatePct: Double?
    let profitFactor: Double?
    let avgTradeReturnPct: Double?
    let predictionStats: TradingBacktestStats
    let equityCurve: [TradingBacktestPoint]
    let trades: [TradingBacktestTrade]
}

nonisolated struct TradingPortfolioResponse: Decodable, Sendable {
    let asOf: String
    let account: Account
    let summary: Summary
    let positions: [PositionRow]
    let recentOrders: [OrderRow]
    let equityCurve: [EquityPoint]
    let scorecard: [String: ScorecardRow]

    struct Account: Decodable, Sendable {
        let id: String
        let name: String
        let startingCashUsd: Double
        let cashUsd: Double
        let maxPositionPct: Double
        let maxGrossExposure: Double
        let dailyLossLimitPct: Double
        let maxDrawdownPct: Double
        let slippageBps: Double
        let autoTradeEnabled: Bool
        let halted: Bool
        let haltReason: String?
    }

    struct Summary: Decodable, Sendable {
        let equityUsd: Double
        let cashUsd: Double
        let positionsValueUsd: Double
        let totalReturnPct: Double
        let unrealizedPnlUsd: Double
        let realizedPnlUsd: Double
        let grossExposurePct: Double
        let openPositions: Int
        let closedTrades: Int
        let winRatePct: Double?
        let profitFactor: Double?
    }

    struct PositionRow: Decodable, Identifiable, Sendable {
        var id: String { symbol }
        let symbol: String
        let side: String
        let shares: Double
        let avgEntryPrice: Double
        let lastPrice: Double
        let lastPriceAt: String
        let priceStatus: String
        let marketValueUsd: Double
        let unrealizedPnlUsd: Double
        let unrealizedPnlPct: Double
        let stopLossPrice: Double?
        let takeProfitPrice: Double?
        let targetExitSession: String?
        let openedAt: String
        let rationale: String
    }

    struct OrderRow: Decodable, Identifiable, Sendable {
        let id: String
        let symbol: String
        let side: String
        let status: String
        let filledShares: Double?
        let fillPrice: Double?
        let slippageUsd: Double?
        let realizedPnlUsd: Double?
        let source: String
        let createdAt: String
        let filledAt: String?
    }

    struct EquityPoint: Decodable, Identifiable, Sendable {
        var id: String { asOf }
        let asOf: String
        let equityUsd: Double
        let cashUsd: Double
        let unrealizedPnlUsd: Double
        let realizedPnlUsd: Double
    }

    struct ScorecardRow: Decodable, Sendable {
        let total: Int
        let settled: Int
        let directionalSettled: Int
        let hitRatePct: Double?
        let avgBrier: Double?
    }
}

nonisolated struct TradingOrderReceiptResponse: Decodable, Sendable {
    let order: Receipt
    struct Receipt: Decodable, Sendable {
        let id: String
        let symbol: String
        let side: String
        let filledShares: Double
        let fillPrice: Double
        let slippageUsd: Double
        let realizedPnlUsd: Double?
    }
}

nonisolated struct TradingRunResponse: Decodable, Sendable {
    let scanned: Int
    let executedOrders: [ExecutedOrder]
    let markAndSettle: MarkSummary?

    struct ExecutedOrder: Decodable, Sendable {
        let symbol: String
        let side: String
        let shares: Double
        let fillPrice: Double
    }
    struct MarkSummary: Decodable, Sendable {
        let halted: Bool
        let haltReason: String?
    }
}

nonisolated struct TradingResetAck: Decodable, Sendable {
    let ok: Bool
}

nonisolated struct TradingSettingsAck: Decodable, Sendable {
    let account: TradingPortfolioResponse.Account
}

// MARK: - NewswireAPI Trading Endpoints

extension NewswireAPI {
    @concurrent func tradingGet<T: Decodable & Sendable>(path: String, query: [URLQueryItem] = []) async throws -> T {
        var components = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false)
        if !query.isEmpty { components?.queryItems = query }
        guard let url = components?.url else { throw WireError.configuration }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            if let apiErr = try? Self.decoder().decode(APIError.self, from: data) { throw apiErr }
            throw WireError.status(response.statusCode)
        }
        return try Self.decoder().decode(T.self, from: data)
    }

    @concurrent func tradingPost<T: Decodable & Sendable>(path: String, bodyData: Data) async throws -> T {
        var request = URLRequest(url: baseURL.appending(path: path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = bodyData
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            if let apiErr = try? Self.decoder().decode(APIError.self, from: data) { throw apiErr }
            throw WireError.status(response.statusCode)
        }
        return try Self.decoder().decode(T.self, from: data)
    }
}

// MARK: - Store

@Observable final class TradingDeskStore {
    static let shared = TradingDeskStore()
    static let horizons = ["1d", "5d", "20d"]

    var horizon: String = "5d"
    var signals: TradingSignalsResponse?
    var focusedPrediction: TradingPrediction?
    var portfolio: TradingPortfolioResponse?
    var backtest: TradingBacktestResponse?

    var loadingSignals = false
    var loadingPortfolio = false
    var runningBacktest = false
    var submittingAction = false

    var errorMessage: String?
    var noticeMessage: String?

    var compactSummary: String {
        if let p = portfolio {
            let eq = Money.text(p.summary.equityUsd)
            let ret = String(format: "%@%.2f%%", p.summary.totalReturnPct >= 0 ? "+" : "", p.summary.totalReturnPct)
            let open = p.summary.openPositions
            return "\(eq) (\(ret)) · \(open) open \(open == 1 ? "position" : "positions")"
        }
        return "Multi-stock movement forecasts, walk-forward backtests & paper desk"
    }

    private func api() throws -> NewswireAPI {
        guard let baseURL = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { throw WireError.configuration }
        return NewswireAPI(baseURL: baseURL)
    }

    func refreshAll(focusSymbol: String? = nil) async {
        async let s: Void = refreshSignals(focusSymbol: focusSymbol)
        async let p: Void = refreshPortfolio()
        _ = await (s, p)
    }

    func refreshSignals(focusSymbol: String? = nil) async {
        loadingSignals = true
        defer { loadingSignals = false }
        do {
            let client = try api()
            let currentHorizon = horizon
            if let sym = focusSymbol?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), !sym.isEmpty {
                async let scanTask: TradingSignalsResponse = client.tradingGet(
                    path: "v1/trading/signals",
                    query: [URLQueryItem(name: "horizon", value: currentHorizon)]
                )
                async let focusTask: TradingPrediction = client.tradingGet(
                    path: "v1/trading/predict",
                    query: [
                        URLQueryItem(name: "symbol", value: sym),
                        URLQueryItem(name: "horizon", value: currentHorizon),
                    ]
                )
                let (scan, focus) = try await (scanTask, focusTask)
                signals = scan
                focusedPrediction = focus
            } else {
                let scan: TradingSignalsResponse = try await client.tradingGet(
                    path: "v1/trading/signals",
                    query: [URLQueryItem(name: "horizon", value: currentHorizon)]
                )
                signals = scan
                if let cur = focusedPrediction, let match = scan.signals.first(where: { $0.symbol == cur.symbol }) {
                    focusedPrediction = match
                } else if focusedPrediction == nil {
                    focusedPrediction = scan.signals.first
                }
            }
            errorMessage = nil
        } catch is CancellationError {
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func predict(symbol: String) async {
        let sym = symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !sym.isEmpty else { return }
        loadingSignals = true
        defer { loadingSignals = false }
        do {
            let pred: TradingPrediction = try await api().tradingGet(
                path: "v1/trading/predict",
                query: [
                    URLQueryItem(name: "symbol", value: sym),
                    URLQueryItem(name: "horizon", value: horizon),
                ]
            )
            focusedPrediction = pred
            errorMessage = nil
        } catch is CancellationError {
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func refreshPortfolio() async {
        loadingPortfolio = true
        defer { loadingPortfolio = false }
        do {
            portfolio = try await api().tradingGet(path: "v1/trading/portfolio")
            errorMessage = nil
        } catch is CancellationError {
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func postJSON<T: Decodable & Sendable>(_ path: String, _ payload: [String: Any]) async throws -> T {
        let bodyData = try JSONSerialization.data(withJSONObject: payload)
        return try await api().tradingPost(path: path, bodyData: bodyData)
    }

    func runBacktest(symbol: String, horizon: String, slippageBps: Double, allowShort: Bool) async {
        let sym = symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !sym.isEmpty else { return }
        runningBacktest = true
        defer { runningBacktest = false }
        do {
            let result: TradingBacktestResponse = try await postJSON("v1/trading/backtest", [
                "symbol": sym,
                "horizon": horizon,
                "slippage_bps": slippageBps,
                "allow_short": allowShort,
            ])
            backtest = result
            errorMessage = nil
        } catch is CancellationError {
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func placeOrder(
        symbol: String,
        side: String,
        notionalUsd: Double?,
        shares: Double?,
        stopLoss: Double?,
        takeProfit: Double?
    ) async -> Bool {
        let sym = symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !sym.isEmpty else { return false }
        submittingAction = true
        defer { submittingAction = false }
        var body: [String: Any] = ["symbol": sym, "side": side]
        if let notionalUsd, notionalUsd > 0 { body["notional_usd"] = notionalUsd }
        if let shares, shares > 0 { body["shares"] = shares }
        if let stopLoss, stopLoss > 0 { body["stop_loss_price"] = stopLoss }
        if let takeProfit, takeProfit > 0 { body["take_profit_price"] = takeProfit }
        do {
            let res: TradingOrderReceiptResponse = try await postJSON("v1/trading/orders", body)
            noticeMessage = "Filled \(res.order.side.uppercased()) \(String(format: "%.2f", res.order.filledShares)) \(res.order.symbol) @ \(Money.text(res.order.fillPrice))"
            errorMessage = nil
            await refreshPortfolio()
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func closePosition(symbol: String) async {
        submittingAction = true
        defer { submittingAction = false }
        do {
            let res: TradingOrderReceiptResponse = try await postJSON(
                "v1/trading/positions/\(symbol.uppercased())/close",
                ["reason": "Closed from iOS Paper Desk"]
            )
            let pnlText = res.order.realizedPnlUsd.map { String(format: " (%@$%.2f)", $0 >= 0 ? "+" : "", $0) } ?? ""
            noticeMessage = "Closed \(res.order.symbol) @ \(Money.text(res.order.fillPrice))\(pnlText)"
            errorMessage = nil
            await refreshPortfolio()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func runAutoCycle() async {
        submittingAction = true
        defer { submittingAction = false }
        do {
            let res: TradingRunResponse = try await postJSON(
                "v1/trading/run",
                ["horizon": horizon, "auto_trade": true]
            )
            noticeMessage = "Scanned \(res.scanned) stocks · \(res.executedOrders.count) auto \(res.executedOrders.count == 1 ? "order" : "orders")"
            errorMessage = nil
            await refreshAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func markAndSettle() async {
        submittingAction = true
        defer { submittingAction = false }
        do {
            let _: TradingRunResponse.MarkSummary = try await postJSON("v1/trading/mark", [:])
            noticeMessage = "Positions marked and matured predictions settled."
            errorMessage = nil
            await refreshPortfolio()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func updateSettings(autoTrade: Bool? = nil, halted: Bool? = nil) async {
        submittingAction = true
        defer { submittingAction = false }
        var body: [String: Any] = [:]
        if let autoTrade { body["auto_trade_enabled"] = autoTrade }
        if let halted { body["halted"] = halted }
        do {
            let _: TradingSettingsAck = try await postJSON("v1/trading/settings", body)
            errorMessage = nil
            await refreshPortfolio()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func resetAccount() async {
        submittingAction = true
        defer { submittingAction = false }
        do {
            let _: TradingResetAck = try await postJSON("v1/trading/reset", ["starting_cash_usd": 100000])
            noticeMessage = "Paper account reset to $100,000."
            errorMessage = nil
            await refreshPortfolio()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Trading Desk Screen

private enum TradingDeskTab: String, CaseIterable, Identifiable {
    case predictions = "Predictions"
    case backtest = "Backtest"
    case paper = "Paper Desk"
    var id: Self { self }
}

struct TradingDeskView: View {
    var initialSymbol: String? = nil

    @State private var store = TradingDeskStore.shared
    @State private var tab: TradingDeskTab = .predictions
    @State private var lookupSymbol = ""
    @State private var btSymbol = "NVDA"
    @State private var btHorizon = "5d"
    @State private var btSlippage = 5.0
    @State private var btAllowShort = true
    @State private var orderSheetSymbol: String?
    @State private var orderSheetSide = "buy"
    @State private var orderSheetStop: Double?
    @State private var orderSheetTarget: Double?
    @State private var showingOrderSheet = false
    @State private var confirmingReset = false

    var body: some View {
        List {
            Section {
                Picker("Workspace", selection: $tab) {
                    ForEach(TradingDeskTab.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }

            if let notice = store.noticeMessage {
                Section {
                    Label(notice, systemImage: "checkmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(.green)
                }
            }

            if let error = store.errorMessage {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                }
            }

            switch tab {
            case .predictions: predictionsSections
            case .backtest: backtestSections
            case .paper: paperDeskSections
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .navigationTitle("Predictions & Paper Desk")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    orderSheetSymbol = store.focusedPrediction?.symbol ?? initialSymbol ?? "NVDA"
                    orderSheetSide = store.focusedPrediction?.action == "SHORT" ? "short" : "buy"
                    orderSheetStop = store.focusedPrediction?.stopLossPrice
                    orderSheetTarget = store.focusedPrediction?.takeProfitPrice
                    showingOrderSheet = true
                } label: {
                    Image(systemName: "plus.circle")
                }
                .accessibilityLabel("Place paper order")
            }
        }
        .refreshable {
            await store.refreshAll(focusSymbol: initialSymbol)
        }
        .task(id: initialSymbol) {
            if let initial = initialSymbol?.uppercased(), !initial.isEmpty {
                btSymbol = initial
                lookupSymbol = initial
            }
            await store.refreshAll(focusSymbol: initialSymbol)
        }
        .sheet(isPresented: $showingOrderSheet) {
            PaperOrderSheet(
                initialSymbol: orderSheetSymbol ?? "NVDA",
                initialSide: orderSheetSide,
                initialStop: orderSheetStop,
                initialTarget: orderSheetTarget
            )
        }
        .confirmationDialog("Reset paper account to $100,000?", isPresented: $confirmingReset, titleVisibility: .visible) {
            Button("Reset to $100,000", role: .destructive) {
                Task { await store.resetAccount() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Closes all open paper positions and clears paper order history.")
        }
    }

    // MARK: 1. Predictions Tab

    @ViewBuilder
    private var predictionsSections: some View {
        Section {
            Picker("Horizon", selection: $store.horizon) {
                ForEach(TradingDeskStore.horizons, id: \.self) { h in
                    Text(h.uppercased()).tag(h)
                }
            }
            .pickerStyle(.segmented)
            .onChange(of: store.horizon) { _, newHorizon in
                btHorizon = newHorizon
                Task { await store.refreshSignals(focusSymbol: store.focusedPrediction?.symbol) }
            }

            HStack {
                TextField("Forecast ticker (e.g. NVDA)", text: $lookupSymbol)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit {
                        Task { await store.predict(symbol: lookupSymbol) }
                    }
                Button("Forecast") {
                    Task { await store.predict(symbol: lookupSymbol) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(lookupSymbol.trimmingCharacters(in: .whitespaces).isEmpty || store.loadingSignals)
            }
        } header: {
            Text("Causal Multi-Factor Forecast")
        }

        if let focused = store.focusedPrediction {
            Section {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline) {
                        HStack(spacing: 8) {
                            Text(focused.symbol).font(.title2.weight(.bold).monospaced())
                            actionBadge(focused.action)
                        }
                        Spacer()
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(focused.baselinePrice.map(Money.text) ?? "—")
                                .font(.headline.monospacedDigit())
                            Text(shortStamp(focused.baselineObservedAt) ?? focused.dataStatus)
                                .font(.caption2)
                                .foregroundStyle(focused.dataStatus == "stale" || focused.dataStatus == "unavailable" ? .orange : .secondary)
                        }
                    }

                    HStack(spacing: 12) {
                        metricColumn("P(up)", focused.probUp.map { String(format: "%.1f%%", $0 * 100) } ?? "—", .primary)
                        metricColumn(
                            "Expected",
                            focused.expectedReturnPct.map { String(format: "%@%.2f%%", $0 >= 0 ? "+" : "", $0) } ?? "—",
                            (focused.expectedReturnPct ?? 0) >= 0 ? .green : .red
                        )
                        metricColumn("Target", focused.targetSession, .secondary)
                    }

                    if let q10 = focused.q10Pct, let q50 = focused.q50Pct, let q90 = focused.q90Pct {
                        Text(String(format: "80%% range: %@%.1f%% to %@%.1f%% (median %@%.1f%%)", q10 >= 0 ? "+" : "", q10, q90 >= 0 ? "+" : "", q90, q50 >= 0 ? "+" : "", q50))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }

                    if let stop = focused.stopLossPrice, let target = focused.takeProfitPrice {
                        Text("ATR risk levels: Stop \(Money.text(stop)) · Target \(Money.text(target))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }

                    Text(focused.rationale)
                        .font(.footnote)
                        .foregroundStyle(.secondary)

                    HStack(spacing: 10) {
                        Button {
                            orderSheetSymbol = focused.symbol
                            orderSheetSide = focused.action == "SHORT" ? "short" : "buy"
                            orderSheetStop = focused.stopLossPrice
                            orderSheetTarget = focused.takeProfitPrice
                            showingOrderSheet = true
                        } label: {
                            Label("Paper Trade", systemImage: "arrow.left.arrow.right")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)

                        Button {
                            btSymbol = focused.symbol
                            btHorizon = focused.horizon
                            tab = .backtest
                            Task { await store.runBacktest(symbol: btSymbol, horizon: btHorizon, slippageBps: btSlippage, allowShort: btAllowShort) }
                        } label: {
                            Label("Backtest", systemImage: "chart.xyaxis.line")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(.vertical, 4)

                DisclosureGroup("6-Factor Breakdown (\(Int((focused.coverageRatio * 100).rounded()))% coverage)") {
                    ForEach(focused.factors) { factor in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text("\(factor.label) (\(Int((factor.weight * 100).rounded()))%)")
                                    .font(.caption.weight(.semibold))
                                Spacer()
                                if let score = factor.score {
                                    Text(String(format: "%+.2f", score))
                                        .font(.caption.weight(.bold).monospacedDigit())
                                        .foregroundStyle(score > 0.05 ? .green : score < -0.05 ? .red : .secondary)
                                } else {
                                    Text("Unavailable")
                                        .font(.caption)
                                        .foregroundStyle(.orange)
                                }
                            }
                            Text(factor.detail)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 2)
                    }
                }
                .font(.subheadline)
            } header: {
                Text("Selected Signal")
            }
        }

        Section {
            if store.loadingSignals && store.signals == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Scanning tracked universe…").foregroundStyle(.secondary)
                }
            } else if let list = store.signals?.signals, !list.isEmpty {
                ForEach(list) { sig in
                    Button {
                        store.focusedPrediction = sig
                        btSymbol = sig.symbol
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(sig.symbol).font(.subheadline.weight(.bold).monospaced())
                                    actionBadge(sig.action)
                                    if sig.dataStatus != "ok" {
                                        Text(sig.dataStatus.uppercased())
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.orange)
                                    }
                                }
                                Text(sig.baselinePrice.map(Money.text) ?? "Price unavailable")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 2) {
                                Text(sig.probUp.map { String(format: "%.0f%% up", $0 * 100) } ?? "—")
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                Text(sig.expectedReturnPct.map { String(format: "%@%.2f%%", $0 >= 0 ? "+" : "", $0) } ?? "—")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle((sig.expectedReturnPct ?? 0) >= 0 ? .green : .red)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            } else {
                Text("Pull to refresh or enter a ticker above.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        } header: {
            Text("Universe Scanner (\(store.horizon.uppercased()))")
        }
    }

    // MARK: 2. Walk-Forward Backtest Tab

    @ViewBuilder
    private var backtestSections: some View {
        Section {
            HStack {
                TextField("Symbol", text: $btSymbol)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                Picker("Horizon", selection: $btHorizon) {
                    ForEach(TradingDeskStore.horizons, id: \.self) { Text($0.uppercased()).tag($0) }
                }
                .labelsHidden()
                .pickerStyle(.menu)
            }
            Toggle("Allow short entries", isOn: $btAllowShort)
            HStack {
                Text("Slippage: \(Int(btSlippage)) bps")
                    .font(.subheadline.monospacedDigit())
                Slider(value: $btSlippage, in: 0...40, step: 1)
            }
            Button {
                Task { await store.runBacktest(symbol: btSymbol, horizon: btHorizon, slippageBps: btSlippage, allowShort: btAllowShort) }
            } label: {
                if store.runningBacktest {
                    HStack {
                        ProgressView()
                        Text("Running walk-forward simulation…")
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    Text("Run Walk-Forward Backtest")
                        .frame(maxWidth: .infinity)
                }
            }
            .buttonStyle(.borderedProminent)
            .disabled(store.runningBacktest || btSymbol.trimmingCharacters(in: .whitespaces).isEmpty)
        } header: {
            Text("Causal Simulation (t-close → t+1 open)")
        }

        if let bt = store.backtest {
            Section {
                HStack(spacing: 12) {
                    metricColumn("Strategy", String(format: "%@%.2f%%", bt.totalReturnPct >= 0 ? "+" : "", bt.totalReturnPct), bt.totalReturnPct >= 0 ? .green : .red)
                    metricColumn("Buy & Hold", String(format: "%@%.2f%%", bt.buyAndHoldReturnPct >= 0 ? "+" : "", bt.buyAndHoldReturnPct), bt.buyAndHoldReturnPct >= 0 ? .green : .red)
                    metricColumn("Sharpe", String(format: "%.2f", bt.sharpeRatio), .primary)
                }
                HStack(spacing: 12) {
                    metricColumn("Max DD", String(format: "%.2f%%", bt.maxDrawdownPct), .orange)
                    metricColumn("Win Rate", bt.winRatePct.map { String(format: "%.0f%% (%d)", $0, bt.totalTrades) } ?? "—", .primary)
                    metricColumn("Brier", bt.predictionStats.brierScore.map { String(format: "%.4f", $0) } ?? "—", .secondary)
                }

                if bt.equityCurve.count >= 2 {
                    Chart {
                        ForEach(bt.equityCurve) { pt in
                            LineMark(
                                x: .value("Date", pt.date),
                                y: .value("Strategy", pt.equity),
                                series: .value("Series", "Strategy")
                            )
                            .foregroundStyle(Color.wireAccent)
                            LineMark(
                                x: .value("Date", pt.date),
                                y: .value("Buy & Hold", pt.benchmarkEquity),
                                series: .value("Series", "Buy & Hold")
                            )
                            .foregroundStyle(.blue.opacity(0.75))
                            .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                        }
                    }
                    .chartXAxis(.hidden)
                    .chartYScale(domain: .automatic(includesZero: false))
                    .frame(height: 170)

                    HStack {
                        Text("\(bt.startDate) → \(bt.endDate)")
                        Spacer()
                        Text("\(bt.sessionsEvaluated) sessions")
                    }
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
            } header: {
                Text("\(bt.symbol) \(bt.horizon.uppercased()) Results")
            }

            if !bt.trades.isEmpty {
                Section("Recent Simulated Trades") {
                    ForEach(bt.trades.suffix(10).reversed()) { tr in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(tr.side.uppercased()) · \(tr.entryDate) → \(tr.exitDate)")
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                Text("\(Money.text(tr.entryPrice)) → \(Money.text(tr.exitPrice)) · \(tr.exitReason.replacingOccurrences(of: "_", with: " "))")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(String(format: "%@%.1f%%", tr.returnPct >= 0 ? "+" : "", tr.returnPct))
                                .font(.caption.weight(.bold).monospacedDigit())
                                .foregroundStyle(tr.pnlUsd >= 0 ? .green : .red)
                        }
                    }
                }
            }
        }
    }

    // MARK: 3. Paper Trading Desk Tab

    @ViewBuilder
    private var paperDeskSections: some View {
        if let p = store.portfolio {
            if p.account.halted {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("Circuit breaker active", systemImage: "hand.raised.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.red)
                        Text(p.account.haltReason ?? "Risk limit breached.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button("Resume Paper Desk") {
                            Task { await store.updateSettings(halted: false) }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }
            }

            Section {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Paper Equity").font(.caption).foregroundStyle(.secondary)
                            Text(Money.text(p.summary.equityUsd))
                                .font(.title.weight(.bold).monospacedDigit())
                        }
                        Spacer()
                        Text(String(format: "%@%.2f%%", p.summary.totalReturnPct >= 0 ? "+" : "", p.summary.totalReturnPct))
                            .font(.subheadline.weight(.bold).monospacedDigit())
                            .foregroundStyle(p.summary.totalReturnPct >= 0 ? .green : .red)
                    }
                    HStack(spacing: 12) {
                        metricColumn("Cash", Money.text(p.summary.cashUsd), .primary)
                        metricColumn("Unrealized", String(format: "%@$%.2f", p.summary.unrealizedPnlUsd >= 0 ? "+" : "", p.summary.unrealizedPnlUsd), p.summary.unrealizedPnlUsd >= 0 ? .green : .red)
                        metricColumn("Realized", String(format: "%@$%.2f", p.summary.realizedPnlUsd >= 0 ? "+" : "", p.summary.realizedPnlUsd), p.summary.realizedPnlUsd >= 0 ? .green : .red)
                    }

                    if p.equityCurve.count >= 2 {
                        Chart(p.equityCurve) { pt in
                            AreaMark(
                                x: .value("As Of", pt.asOf),
                                y: .value("Equity", pt.equityUsd)
                            )
                            .foregroundStyle((p.summary.totalReturnPct >= 0 ? Color.green : Color.red).opacity(0.16))
                            LineMark(
                                x: .value("As Of", pt.asOf),
                                y: .value("Equity", pt.equityUsd)
                            )
                            .foregroundStyle(p.summary.totalReturnPct >= 0 ? .green : .red)
                        }
                        .chartXAxis(.hidden)
                        .chartYScale(domain: .automatic(includesZero: false))
                        .frame(height: 120)
                    }

                    HStack(spacing: 8) {
                        Button("Scan & Trade") {
                            Task { await store.runAutoCycle() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(store.submittingAction)

                        Button("Mark & Settle") {
                            Task { await store.markAndSettle() }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(store.submittingAction)

                        Spacer()
                        Button("Reset", role: .destructive) {
                            confirmingReset = true
                        }
                        .font(.caption)
                    }
                }
                .padding(.vertical, 4)

                Toggle("Autonomous paper trading", isOn: Binding(
                    get: { p.account.autoTradeEnabled },
                    set: { enabled in Task { await store.updateSettings(autoTrade: enabled) } }
                ))
            } header: {
                Text("Simulated Account · Max \(Int(p.account.maxPositionPct * 100))% per position")
            }

            Section("Open Positions (\(p.positions.count))") {
                if p.positions.isEmpty {
                    Text("No open paper positions. Tap + to place a paper order or tap Scan & Trade.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(p.positions) { pos in
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(pos.symbol).font(.subheadline.weight(.bold).monospaced())
                                    actionBadge(pos.side == "long" ? "BUY" : "SHORT")
                                    if pos.priceStatus != "ok" {
                                        Text(pos.priceStatus.uppercased()).font(.caption2).foregroundStyle(.orange)
                                    }
                                }
                                Text("\(String(format: "%.2f", pos.shares)) sh @ \(Money.text(pos.avgEntryPrice)) → \(Money.text(pos.lastPrice))")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                if let stop = pos.stopLossPrice, let target = pos.takeProfitPrice {
                                    Text("Stop \(Money.text(stop)) · Target \(Money.text(target))")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 2) {
                                Text(String(format: "%@$%.2f", pos.unrealizedPnlUsd >= 0 ? "+" : "", pos.unrealizedPnlUsd))
                                    .font(.subheadline.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(pos.unrealizedPnlUsd >= 0 ? .green : .red)
                                Text(String(format: "%@%.2f%%", pos.unrealizedPnlPct >= 0 ? "+" : "", pos.unrealizedPnlPct))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .swipeActions(edge: .trailing) {
                            Button("Close", role: .destructive) {
                                Task { await store.closePosition(symbol: pos.symbol) }
                            }
                        }
                    }
                }
            }

            Section("Prediction Scorecard") {
                ForEach(TradingDeskStore.horizons, id: \.self) { h in
                    if let sc = p.scorecard[h] {
                        HStack {
                            Text("\(h.uppercased()) Horizon").font(.subheadline.weight(.medium))
                            Spacer()
                            VStack(alignment: .trailing, spacing: 1) {
                                Text(sc.hitRatePct.map { String(format: "%.1f%% hit", $0) } ?? "Warming up")
                                    .font(.subheadline.weight(.semibold).monospacedDigit())
                                Text("\(sc.settled)/\(sc.total) settled" + (sc.avgBrier.map { String(format: " · Brier %.4f", $0) } ?? ""))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }

            if !p.recentOrders.isEmpty {
                Section("Recent Paper Orders") {
                    ForEach(p.recentOrders.prefix(12)) { ord in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(ord.side.uppercased()) \(ord.symbol)").font(.subheadline.weight(.semibold).monospaced())
                                Text("\(ord.source.replacingOccurrences(of: "_", with: " ")) · \(shortStamp(ord.filledAt ?? ord.createdAt) ?? "")")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 2) {
                                if let sh = ord.filledShares, let px = ord.fillPrice {
                                    Text("\(String(format: "%.2f", sh)) @ \(Money.text(px))")
                                        .font(.caption.monospacedDigit())
                                }
                                if let pnl = ord.realizedPnlUsd {
                                    Text(String(format: "%@$%.2f", pnl >= 0 ? "+" : "", pnl))
                                        .font(.caption2.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(pnl >= 0 ? .green : .red)
                                }
                            }
                        }
                    }
                }
            }
        } else {
            Section {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading paper trading desk…").foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: Small UI Helpers

    private func metricColumn(_ title: String, _ value: String, _ tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(value)
                .font(.subheadline.weight(.bold).monospacedDigit())
                .foregroundStyle(tint)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func actionBadge(_ action: String) -> some View {
        let color: Color = action == "BUY" ? .green : action == "SHORT" ? .red : .secondary
        return Text(action)
            .font(.caption2.weight(.bold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.16), in: Capsule())
            .foregroundStyle(color)
    }

    private func shortStamp(_ iso: String?) -> String? {
        guard let iso else { return nil }
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = fmt.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        return date?.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }
}

// MARK: - Paper Order Composer Sheet

private struct PaperOrderSheet: View {
    let initialSymbol: String
    let initialSide: String
    let initialStop: Double?
    let initialTarget: Double?

    @State private var symbol = ""
    @State private var side = "buy"
    @State private var sizing = "notional"
    @State private var amountText = "5000"
    @State private var stopText = ""
    @State private var targetText = ""
    @State private var store = TradingDeskStore.shared
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("Paper Order") {
                    TextField("Ticker symbol", text: $symbol)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                    Picker("Side", selection: $side) {
                        Text("Buy").tag("buy")
                        Text("Sell").tag("sell")
                        Text("Short").tag("short")
                        Text("Cover").tag("cover")
                    }
                    .pickerStyle(.segmented)
                    Picker("Size by", selection: $sizing) {
                        Text("Dollars ($)").tag("notional")
                        Text("Shares").tag("shares")
                    }
                    .pickerStyle(.segmented)
                    TextField(sizing == "notional" ? "Dollar amount" : "Share count", text: $amountText)
                        .keyboardType(.decimalPad)
                }
                Section("Optional Risk Levels") {
                    TextField("Stop-loss price ($)", text: $stopText)
                        .keyboardType(.decimalPad)
                    TextField("Take-profit price ($)", text: $targetText)
                        .keyboardType(.decimalPad)
                }
                Section {
                    Button {
                        Task {
                            let amt = Double(amountText)
                            let ok = await store.placeOrder(
                                symbol: symbol,
                                side: side,
                                notionalUsd: sizing == "notional" ? amt : nil,
                                shares: sizing == "shares" ? amt : nil,
                                stopLoss: Double(stopText),
                                takeProfit: Double(targetText)
                            )
                            if ok { dismiss() }
                        }
                    } label: {
                        Text(store.submittingAction ? "Submitting…" : "Submit Paper \(side.capitalized)")
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(store.submittingAction || symbol.trimmingCharacters(in: .whitespaces).isEmpty || (Double(amountText) ?? 0) <= 0)
                } footer: {
                    Text("Simulated paper trade only. Enforces position caps and volatility-scaled slippage.")
                }
            }
            .navigationTitle("Paper Order")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .onAppear {
                symbol = initialSymbol
                side = initialSide
                if let initialStop { stopText = String(format: "%.2f", initialStop) }
                if let initialTarget { targetText = String(format: "%.2f", initialTarget) }
            }
        }
    }
}
