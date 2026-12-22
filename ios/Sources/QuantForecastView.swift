import SwiftUI

// MARK: - Models (matched to /v1/quant/forecast, /v1/quant/status, /v1/quant/options)

nonisolated struct QuantForecastResponse: Decodable, Sendable {
    let symbol: String
    let asOf: Date
    let spot: Double?
    let barFreshness: String
    let barObservedAt: Date?
    let vix: VixSnapshot?
    let circuitBreakers: CircuitBreakers
    let hmm: HMM
    let harRvJ: HarRvJ
    let hawkes: Hawkes
    let surface: Surface
    let horizons: [String: HorizonForecast]
    let options1Dte: Options1DTE

    struct VixSnapshot: Decodable, Sendable {
        let level: Double?
        let observedAt: Date?
        let freshness: String?
    }
    struct CircuitBreakers: Decodable, Sendable {
        let halted: Bool
        let reasons: [String]
    }
    struct HMM: Decodable, Sendable {
        let probs: [Double]
        let regime: String
    }
    struct HarRvJ: Decodable, Sendable {
        let status: String
        let sessionsUsed: Int?
        let annualizedVol1DPct: Double?
        let jumpRatio: Double?
    }
    struct Hawkes: Decodable, Sendable {
        let status: String
        let canonicalCount: Int?
        let directionalFast: Double?
        let volExpansionIntensity: Double?
    }
    struct Surface: Decodable, Sendable {
        let status: String
        let observedAt: Date?
        let atmIv1d: Double?
        let straddleExpectedMovePct: Double?
    }
    struct Conformal: Decodable, Sendable {
        let method: String
        let lower: Double
        let upper: Double
        let conformalExpansion: Double?
    }
    struct HorizonForecast: Decodable, Sendable {
        let targetSession: String
        let status: String
        let quantiles: [Double]?
        let conformal: Conformal?
        let expertWeights: [String: Double]?
    }
    struct Options1DTE: Decodable, Sendable {
        let entryWindowActive: Bool
        let selected: SelectedOption
    }
    struct SelectedOption: Decodable, Sendable {
        let structure: String
        let expectedEvOnRisk: Double
        let metaProbProfit: Double
        let contracts: Int
        let maxRiskTotalUsd: Double
        let vetoReasons: [String]
    }
}

nonisolated struct QuantStatusResponse: Decodable, Sendable {
    let symbol: String
    let asOf: Date
    let paperAccount: PaperAccount
    let selfCorrection: [String: HorizonSelfCorrection]
    let models: [QuantModelRow]
    let recentOutcomes: [QuantOutcomeRow]
    let recentDriftEvents: [QuantDriftEvent]

    struct PaperAccount: Decodable, Sendable {
        let equityUsd: Double
        let dailyPnlPct: Double
        let rolling10dDrawdownPct: Double
        let openRiskUsd: Double
    }
    struct ConformalCoverage: Decodable, Sendable {
        let method: String
        let updates: Int
        let empiricalHitRate: Double?
        let consecutiveMisses: Int?
    }
    struct HorizonSelfCorrection: Decodable, Sendable {
        let updatedAt: Date?
        let expertWeights: [String: Double]
        let skipThrottled: Bool
        let conformalCoverage: ConformalCoverage?
        let adwinDrifts: Int
    }
    struct QuantModelRow: Decodable, Sendable, Identifiable {
        let id: String
        let horizon: String
        let family: String
        let version: String
        let status: String
        let eValue: Double
        let eCount: Int
        let createdAt: Date?
    }
    struct QuantOutcomeRow: Decodable, Sendable, Identifiable {
        var id: String { forecastId }
        let forecastId: String
        let horizon: String
        let targetSession: String
        let baselinePrice: Double
        let endpointPrice: Double
        let returnPct: Double
        let inInterval90: Bool
        let pinballLoss: Double
        let winklerScore: Double
        let conformal: QuantForecastResponse.Conformal?
        let quantiles: [Double]?
    }
    struct QuantDriftEvent: Decodable, Sendable, Identifiable {
        let id: String
        let horizon: String
        let kind: String
        let severity: String
        let createdAt: Date?
    }
}

nonisolated struct QuantOptionsResponse: Decodable, Sendable {
    let symbol: String
    let trades: [Trade]

    struct Trade: Decodable, Sendable, Identifiable {
        let id: String
        let targetSession: String
        let structure: String
        let status: String
        let reason: String
        let expectedEvOnRisk: Double
        let maxRiskUsd: Double
        let realizedPnlUsd: Double?
        let entryAt: Date?
    }
}

// MARK: - NewswireAPI Quant Endpoints

extension NewswireAPI {
    @concurrent func quantRaw(path: String, symbol: String) async throws -> Data {
        var components = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "symbol", value: symbol)]
        guard let url = components?.url else { throw WireError.configuration }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else { throw WireError.status(response.statusCode) }
        return data
    }

    @concurrent func quantRequest<T: Decodable & Sendable>(path: String, symbol: String) async throws -> T {
        let data = try await quantRaw(path: path, symbol: symbol)
        return try Self.decoder().decode(T.self, from: data)
    }
}

// MARK: - Store

@Observable final class QuantStore {
    static let shared = QuantStore()
    static let symbols = ["SPY", "QQQ", "IWM", "SPX", "XSP", "NDX"]

    var symbol: String = "SPY"
    private(set) var forecastBySymbol: [String: QuantForecastResponse] = [:]
    private(set) var statusBySymbol: [String: QuantStatusResponse] = [:]
    private(set) var optionsBySymbol: [String: QuantOptionsResponse] = [:]
    private(set) var fetchedAtBySymbol: [String: Date] = [:]
    private(set) var loading = false
    private(set) var failedBySymbol: Set<String> = []
    private(set) var partialWarningBySymbol: [String: String] = [:]
    @ObservationIgnored private var inFlight: Set<String> = []

    var failed: Bool { failedBySymbol.contains(symbol) }
    var partialWarning: String? { partialWarningBySymbol[symbol] }

    var forecast: QuantForecastResponse? { forecastBySymbol[symbol] }
    var status: QuantStatusResponse? { statusBySymbol[symbol] }
    var options: QuantOptionsResponse? { optionsBySymbol[symbol] }
    var fetchedAt: Date? { fetchedAtBySymbol[symbol] }

    private func restoreIfNeeded(symbol sym: String) async {
        guard forecastBySymbol[sym] == nil else { return }
        let loaded = await Task.detached(priority: .utility) { () -> (QuantForecastResponse?, QuantStatusResponse?, QuantOptionsResponse?, Date?) in
            let decoder = NewswireAPI.decoder()
            let f = DiskCache.load(namespace: "quant", key: "forecast-\(sym)", as: QuantForecastResponse.self, decoder: decoder)
            let s = DiskCache.load(namespace: "quant", key: "status-\(sym)", as: QuantStatusResponse.self, decoder: decoder)
            let o = DiskCache.load(namespace: "quant", key: "options-\(sym)", as: QuantOptionsResponse.self, decoder: decoder)
            let stamps = [f?.fetchedAt, s?.fetchedAt, o?.fetchedAt].compactMap { $0 }
            return (f?.value, s?.value, o?.value, stamps.min())
        }.value
        guard forecastBySymbol[sym] == nil else { return }
        if let f = loaded.0 { forecastBySymbol[sym] = f }
        if let s = loaded.1 { statusBySymbol[sym] = s }
        if let o = loaded.2 { optionsBySymbol[sym] = o }
        if let stamp = loaded.3 { fetchedAtBySymbol[sym] = stamp }
    }

    func refresh(symbol target: String? = nil, force: Bool = false) async {
        let sym = target ?? symbol
        await restoreIfNeeded(symbol: sym)
        let ttl: TimeInterval = MarketClock.isExtendedTrading() ? 60 : 15 * 60
        if !force, let last = fetchedAtBySymbol[sym], Date().timeIntervalSince(last) < ttl { return }
        guard inFlight.insert(sym).inserted else { return }
        defer { inFlight.remove(sym) }
        loading = true
        defer { loading = false }

        async let fResult: Result<Data, Error> = fetchResult("v1/quant/forecast", symbol: sym)
        async let sResult: Result<Data, Error> = fetchResult("v1/quant/status", symbol: sym)
        async let oResult: Result<Data, Error> = fetchResult("v1/quant/options", symbol: sym)
        let (fr, sr, or) = await (fResult, sResult, oResult)
        guard !Task.isCancelled else { return }

        let now = Date()
        var succeeded = 0
        var missingParts: [String] = []

        if case .success(let fd) = fr,
           let f = await Task.detached(priority: .userInitiated, operation: { try? NewswireAPI.decoder().decode(QuantForecastResponse.self, from: fd) }).value {
            forecastBySymbol[sym] = f
            DiskCache.save(namespace: "quant", key: "forecast-\(sym)", payload: fd, at: now)
            succeeded += 1
        } else {
            missingParts.append("forecasts")
        }

        if case .success(let sd) = sr,
           let s = await Task.detached(priority: .userInitiated, operation: { try? NewswireAPI.decoder().decode(QuantStatusResponse.self, from: sd) }).value {
            statusBySymbol[sym] = s
            DiskCache.save(namespace: "quant", key: "status-\(sym)", payload: sd, at: now)
            succeeded += 1
        } else {
            missingParts.append("calibration")
        }

        if case .success(let od) = or,
           let o = await Task.detached(priority: .userInitiated, operation: { try? NewswireAPI.decoder().decode(QuantOptionsResponse.self, from: od) }).value {
            optionsBySymbol[sym] = o
            DiskCache.save(namespace: "quant", key: "options-\(sym)", payload: od, at: now)
            succeeded += 1
        } else {
            missingParts.append("options ledger")
        }

        if succeeded == 0 {
            failedBySymbol.insert(sym)
            partialWarningBySymbol[sym] = nil
        } else {
            failedBySymbol.remove(sym)
            fetchedAtBySymbol[sym] = now
            partialWarningBySymbol[sym] = missingParts.isEmpty
                ? nil
                : "Partial refresh: couldn't update \(missingParts.joined(separator: ", ")). Retained sections may be older."
        }
    }

    private func fetchResult(_ path: String, symbol: String) async -> Result<Data, Error> {
        do {
            return .success(try await fetchRaw(path, symbol: symbol))
        } catch {
            return .failure(error)
        }
    }

    private func fetchRaw(_ path: String, symbol: String) async throws -> Data {
        guard let baseURL = NewswireAPI.validatedURL(FeedStore.shared.serverURL) else { throw WireError.configuration }
        return try await NewswireAPI(baseURL: baseURL).quantRaw(path: path, symbol: symbol)
    }

    func loadPreview() {
        forecastBySymbol["SPY"] = QuantPreviewData.forecast
        statusBySymbol["SPY"] = QuantPreviewData.status
        optionsBySymbol["SPY"] = QuantPreviewData.options
        fetchedAtBySymbol["SPY"] = Date()
        failedBySymbol.removeAll()
        partialWarningBySymbol.removeAll()
    }
}

// MARK: - Main Quant Forecast & Self-Correction Screen

struct QuantForecastView: View {
    var initialSymbol: String? = nil
    var preview: Bool = false
    var scrollToSection: String? = nil
    var pushed: Bool = false

    @State private var store = QuantStore.shared
    @State private var calibrationHorizon = "1d"
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase

    var body: some View {
        if pushed { content } else { NavigationStack { content }.presentationDetents([.large]) }
    }

    private var content: some View {
        Group {
            ScrollViewReader { proxy in
                List {
                    Section {
                        Picker("Symbol", selection: $store.symbol) {
                            ForEach(QuantStore.symbols, id: \.self) { Text($0).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }

                    if let f = store.forecast {
                        heroRegimeSection(f)
                        horizonsSection(f)
                        optionsDecisionSection(f, status: store.status, ledger: store.options)
                        if let s = store.status {
                            settledOutcomesSection(s)
                            diagnosticsSection(f, status: s)
                        }
                    } else if store.failed {
                        Section {
                            Text("Couldn't load live return forecasts.")
                                .foregroundStyle(.secondary)
                            Button("Retry", systemImage: "arrow.clockwise") {
                                Task { await store.refresh(force: true) }
                            }
                        }
                    } else {
                        Section {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Loading return distributions…").foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                .scrollEdgeEffectStyle(.soft, for: .all)
                .onChange(of: store.forecast != nil) { _, ready in
                    if ready, let target = scrollToSection {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            proxy.scrollTo(target, anchor: .top)
                        }
                    }
                }
            }
            .navigationTitle("Return Forecasts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if !pushed {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            }
            .refreshable {
                guard !preview else { return }
                await store.refresh(force: true)
            }
            .task(id: "\(store.symbol)-\(phase == .active)-\(preview)") {
                if let initial = initialSymbol, QuantStore.symbols.contains(initial), store.symbol != initial {
                    store.symbol = initial
                }
                if preview {
                    store.loadPreview()
                    return
                }
                guard phase == .active else { return }
                var first = true
                while !Task.isCancelled {
                    await store.refresh(force: !first)
                    first = false
                    do { try await Task.sleep(for: .seconds(60)) } catch { return }
                }
            }
        }
    }

    // MARK: Sections

    @ViewBuilder
    private func heroRegimeSection(_ f: QuantForecastResponse) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(f.symbol)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        let isIndex = ["SPX", "NDX", "XSP"].contains(f.symbol)
                        Text(f.spot.map { isIndex ? String(format: "%.2f", $0) : String(format: "$%.2f", $0) } ?? "—")
                            .font(.title.weight(.bold))
                            .monospacedDigit()
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 4) {
                        regimeBadge(f.hmm.regime)
                        let obsText = f.barObservedAt.map { "Bar \($0.formatted(date: .omitted, time: .shortened))" } ?? "Bar time n/a"
                        Text("\(f.barFreshness.capitalized) · \(obsText)")
                            .font(.caption2)
                            .foregroundStyle(f.barFreshness == "stale" || f.barFreshness == "unavailable" ? .orange : .secondary)
                    }
                }

                // 3-State Volatility Regime Probability Strip
                if f.hmm.probs.count == 3 {
                    VStack(alignment: .leading, spacing: 4) {
                        GeometryReader { geo in
                            HStack(spacing: 2) {
                                Capsule().fill(.green.opacity(0.75)).frame(width: max(4, geo.size.width * f.hmm.probs[0]))
                                Capsule().fill(.orange.opacity(0.8)).frame(width: max(4, geo.size.width * f.hmm.probs[1]))
                                Capsule().fill(.red.opacity(0.85)).frame(width: max(4, geo.size.width * f.hmm.probs[2]))
                            }
                        }
                        .frame(height: 6)
                        HStack {
                            Text("Calm \(Int(round(f.hmm.probs[0] * 100)))%").foregroundStyle(.green)
                            Spacer()
                            Text("Elevated \(Int(round(f.hmm.probs[1] * 100)))%").foregroundStyle(.orange)
                            Spacer()
                            Text("Stress \(Int(round(f.hmm.probs[2] * 100)))%").foregroundStyle(.red)
                        }
                        .font(.caption2.weight(.medium))
                        .monospacedDigit()
                    }
                }

                Divider()

                HStack(spacing: 12) {
                    metricTile(
                        title: "Realized Vol (1d)",
                        value: f.harRvJ.annualizedVol1DPct.map { String(format: "%.1f%%", $0) } ?? "—",
                        sub: f.vix?.level.map { String(format: "VIX %.1f", $0) } ?? f.harRvJ.status
                    )
                    metricTile(
                        title: "News Pressure",
                        value: f.hawkes.directionalFast.map { String(format: "%+.2f", $0) } ?? "—",
                        sub: f.hawkes.volExpansionIntensity.map { String(format: "Vol %+.2f", $0) } ?? f.hawkes.status
                    )
                    metricTile(
                        title: "1DTE Stance",
                        value: f.options1Dte.selected.structure == "SKIP" ? "STAND ASIDE" : f.options1Dte.selected.structure.uppercased(),
                        sub: f.circuitBreakers.halted ? "Breaker Halted" : (f.surface.observedAt.map { "Opt \($0.formatted(date: .omitted, time: .shortened))" } ?? "Options \(f.surface.status)")
                    )
                }

                if f.circuitBreakers.halted {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        Text("Risk pause active: \(f.circuitBreakers.reasons.joined(separator: "; "))")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                }

                if store.failed {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "wifi.exclamationmark").foregroundStyle(.orange)
                        Text(store.fetchedAt.map { "Refresh failed · showing cached snapshot from \($0.formatted(date: .omitted, time: .shortened))" } ?? "Refresh failed · showing cached snapshot")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                } else if let partial = store.partialWarning {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                        Text(partial)
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                }
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func horizonsSection(_ f: QuantForecastResponse) -> some View {
        Section {
            ForEach(["1d", "1w", "1m"], id: \.self) { key in
                if let h = f.horizons[key], let q = h.quantiles, q.count >= 9 {
                    let lo90 = h.conformal?.lower ?? q[0]
                    let hi90 = h.conformal?.upper ?? q[8]
                    let lo60 = q[2]
                    let med = q[4]
                    let hi60 = q[6]
                    let scale = max(abs(lo90), abs(hi90), 0.015)

                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(horizonTitle(key))
                                .font(.subheadline.weight(.semibold))
                            Text("→ \(h.targetSession)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            statusChip(h.status)
                        }

                        QuantileRangeTrack(lo90: lo90, lo60: lo60, median: med, hi60: hi60, hi90: hi90, scale: scale)
                            .frame(height: 22)

                        HStack {
                            VStack(alignment: .leading, spacing: 1) {
                                Text("90% Range").font(.caption2).foregroundStyle(.secondary)
                                Text("\(fmtPct(lo90)) to \(fmtPct(hi90))")
                                    .font(.caption.weight(.semibold))
                                    .monospacedDigit()
                            }
                            Spacer()
                            VStack(alignment: .center, spacing: 1) {
                                Text("Median").font(.caption2).foregroundStyle(.secondary)
                                Text(fmtPct(med))
                                    .font(.caption.weight(.semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(med > 0.0005 ? .green : med < -0.0005 ? .red : .primary)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 1) {
                                Text("60% Core").font(.caption2).foregroundStyle(.secondary)
                                Text("\(fmtPct(lo60)) to \(fmtPct(hi60))")
                                    .font(.caption.weight(.medium))
                                    .monospacedDigit()
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if let spot = f.spot, spot > 0 {
                            let pLo = spot * exp(lo90)
                            let pMed = spot * exp(med)
                            let pHi = spot * exp(hi90)
                            let prefix = ["SPX", "NDX", "XSP"].contains(f.symbol) ? "" : "$"
                            Text("Price 90% range: \(prefix)\(String(format: "%.2f", pLo)) – \(prefix)\(String(format: "%.2f", pHi))  (mid \(prefix)\(String(format: "%.2f", pMed)))")
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        } header: {
            Text("Expected Return Ranges")
        } footer: {
            Text("Outer bar shows the calibrated 90% outcome band, inner bar shows the central 60% range, and the dot marks the median.")
        }
    }

    @ViewBuilder
    private func optionsDecisionSection(_ f: QuantForecastResponse, status: QuantStatusResponse?, ledger: QuantOptionsResponse?) -> some View {
        Section {
            let sel = f.options1Dte.selected
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(sel.structure == "SKIP" ? "Stand aside (no trade)" : sel.structure.replacingOccurrences(of: "_", with: " ").capitalized)
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    if let acct = status?.paperAccount {
                        Text(String(format: "Paper $%.0f", acct.equityUsd))
                            .font(.caption.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
                if !sel.vetoReasons.isEmpty {
                    Text(sel.vetoReasons.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if let acct = status?.paperAccount {
                    HStack(spacing: 14) {
                        Text(String(format: "Day P&L %+.2f%%", acct.dailyPnlPct * 100))
                        Text(String(format: "10d DD %.2f%%", acct.rolling10dDrawdownPct * 100))
                        Text(String(format: "Open Risk $%.0f", acct.openRiskUsd))
                    }
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 2)

            if let trades = ledger?.trades, !trades.isEmpty {
                ForEach(trades.prefix(4)) { t in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(t.targetSession) · \(t.structure)")
                                .font(.caption.weight(.semibold))
                            Text(t.reason)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        Text(t.realizedPnlUsd.map { String(format: "%+$%.0f", $0) } ?? t.status.capitalized)
                            .font(.caption.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle((t.realizedPnlUsd ?? 0) > 0 ? .green : (t.realizedPnlUsd ?? 0) < 0 ? .red : .secondary)
                    }
                }
            }
        } header: {
            Text("Next-Day Options Window (3:30–3:45 PM ET)")
        }
    }

    @ViewBuilder
    private func diagnosticsSection(_ f: QuantForecastResponse, status s: QuantStatusResponse) -> some View {
        Section {
            DisclosureGroup("Model & Calibration Diagnostics") {
                Picker("Horizon", selection: $calibrationHorizon) {
                    Text("1D").tag("1d")
                    Text("1W").tag("1w")
                    Text("1M").tag("1m")
                }
                .pickerStyle(.segmented)
                .padding(.vertical, 4)

                if let sc = s.selfCorrection[calibrationHorizon] {
                    if let cov = sc.conformalCoverage {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Interval calibration (\(cov.method))")
                                    .font(.caption.weight(.semibold))
                                Text("\(cov.updates) settled · \(cov.consecutiveMisses ?? 0) misses in a row · \(sc.adwinDrifts) drift alerts")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(cov.empiricalHitRate.map { "\(Int(round($0 * 100)))%" } ?? "Warming up")
                                .font(.subheadline.weight(.bold).monospacedDigit())
                                .foregroundStyle((cov.empiricalHitRate ?? 0.9) >= 0.85 ? .green : .orange)
                        }
                    }

                    if sc.skipThrottled {
                        Label("Abstain weight above 50% — live sizing paused.", systemImage: "hand.raised.fill")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Ensemble weights (\(calibrationHorizon.uppercased()))")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        let ordered = sc.expertWeights.sorted { $0.value > $1.value }
                        ForEach(ordered, id: \.key) { name, weight in
                            HStack(spacing: 8) {
                                Text(expertLabel(name))
                                    .font(.caption)
                                    .frame(width: 112, alignment: .leading)
                                    .foregroundStyle(name == "SKIP" ? .orange : .primary)
                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule().fill(.quaternary)
                                        Capsule()
                                            .fill(name == "SKIP" ? Color.orange : Color.wireAccent)
                                            .frame(width: max(3, geo.size.width * min(1, weight)))
                                    }
                                }
                                .frame(height: 6)
                                Text(String(format: "%.1f%%", weight * 100))
                                    .font(.caption2.weight(.medium).monospacedDigit())
                                    .frame(width: 42, alignment: .trailing)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                    .id("selfCorrection")
                }

                if !s.recentDriftEvents.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Recent regime / error drift events")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        ForEach(s.recentDriftEvents.prefix(5)) { ev in
                            HStack {
                                Text("\(ev.horizon.uppercased()) · \(ev.kind.replacingOccurrences(of: "_", with: " "))")
                                    .font(.caption)
                                Spacer()
                                Text(ev.severity.uppercased())
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(ev.severity == "critical" ? .red : .orange)
                            }
                        }
                    }
                    .padding(.top, 4)
                }

                let active = s.models.filter { $0.status == "shadow" || $0.status == "champion" }
                if !active.isEmpty {
                    let horizonOrder = ["1d": 0, "1w": 1, "1m": 2]
                    let deduped = Dictionary(grouping: active, by: { "\($0.horizon)-\($0.family)-\($0.status)" })
                        .compactMap { $0.value.first }
                        .sorted {
                            let a = horizonOrder[$0.horizon] ?? 9
                            let b = horizonOrder[$1.horizon] ?? 9
                            return a != b ? a < b : $0.family < $1.family
                        }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Champion & shadow challengers")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        ForEach(deduped) { m in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text("\(m.horizon.uppercased()) · \(expertLabel(m.family))")
                                        .font(.caption.weight(.medium))
                                    Spacer()
                                    Text(m.status.uppercased())
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(m.status == "champion" ? .green : .blue)
                                }
                                HStack {
                                    Text(String(format: "E-value %.2f / 20.0", m.eValue))
                                        .font(.caption2.monospacedDigit())
                                    Spacer()
                                    Text("\(m.eCount) settled").font(.caption2).foregroundStyle(.secondary)
                                }
                                ProgressView(value: min(1.0, max(0.0, m.eValue / 20.0)))
                                    .tint(m.eValue >= 20 ? .green : Color.wireAccent)
                            }
                        }
                    }
                    .padding(.top, 6)
                }

                Text("Computed \(f.asOf.formatted(date: .omitted, time: .shortened))")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .padding(.top, 4)
            }
            .font(.subheadline)
        } header: {
            Text("Diagnostics")
        }
    }

    @ViewBuilder
    private func settledOutcomesSection(_ s: QuantStatusResponse) -> some View {
        Section {
            if s.recentOutcomes.isEmpty {
                Text("No settled outcomes yet for \(s.symbol). Forecasts settle automatically after session close.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(s.recentOutcomes.prefix(8)) { o in
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text("\(o.targetSession) · \(o.horizon.uppercased())")
                                    .font(.subheadline.weight(.semibold))
                                Text(o.inInterval90 ? "HIT 90%" : "MISS")
                                    .font(.caption2.weight(.bold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background((o.inInterval90 ? Color.green : Color.red).opacity(0.16), in: Capsule())
                                    .foregroundStyle(o.inInterval90 ? .green : .red)
                            }
                            Text(String(format: "%.2f → %.2f · Pinball %.4f", o.baselinePrice, o.endpointPrice, o.pinballLoss))
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                            if let c = o.conformal {
                                Text("Pred 90%: \(fmtPct(c.lower)) to \(fmtPct(c.upper))")
                                    .font(.caption2)
                                    .monospacedDigit()
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Text(String(format: "%+.2f%%", o.returnPct))
                            .font(.subheadline.weight(.bold))
                            .monospacedDigit()
                            .foregroundStyle(o.returnPct >= 0 ? .green : .red)
                    }
                    .padding(.vertical, 2)
                }
            }
        } header: {
            Text("Settled Forecasts vs. Actual")
        }
    }

    // MARK: Small UI Helpers

    private func metricTile(title: String, value: String, sub: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            Text(value).font(.subheadline.weight(.bold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
            Text(sub).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func regimeBadge(_ regime: String) -> some View {
        let color: Color = regime == "stress" ? .red : regime == "elevated" ? .orange : .green
        return Text("Regime: \(regime.capitalized)")
            .font(.caption2.weight(.bold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.16), in: Capsule())
            .foregroundStyle(color)
    }

    private func statusChip(_ status: String) -> some View {
        let color: Color = status == "ok" ? .green : (status == "partial" ? .orange : .secondary)
        return Text(status.uppercased())
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(color)
    }

    private func horizonTitle(_ key: String) -> String {
        switch key {
        case "1d": "1-Day"
        case "1w": "1-Week (5d)"
        case "1m": "1-Month (21d)"
        default: key.uppercased()
        }
    }

    private func expertLabel(_ name: String) -> String {
        switch name.lowercased().replacingOccurrences(of: "_", with: "") {
        case "harrvjlinear": "HAR-RV-J Linear"
        case "gbdtcatboostmq": "CatBoost MQ"
        case "gbdtlgbmq": "LightGBM Q"
        case "newshawkesspecialist": "News Hawkes"
        case "tsfmprior": "Chronos-2 Prior"
        case "skip": "SKIP Abstain"
        default: name
        }
    }

    private func fmtPct(_ logRet: Double) -> String {
        String(format: "%+.2f%%", (exp(logRet) - 1.0) * 100.0)
    }
}

// MARK: - Quantile Range Visualization Bar

private struct QuantileRangeTrack: View {
    let lo90: Double
    let lo60: Double
    let median: Double
    let hi60: Double
    let hi90: Double
    let scale: Double

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let pos: (Double) -> CGFloat = { v in
                let clamped = min(max(v / scale, -1), 1)
                return w * (0.5 + 0.46 * clamped)
            }
            let xLo90 = pos(lo90)
            let xHi90 = pos(hi90)
            let xLo60 = pos(lo60)
            let xHi60 = pos(hi60)
            let xMed = pos(median)
            let xZero = pos(0)

            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.secondary.opacity(0.14))
                    .frame(height: 6)
                // 90% outer conformal interval
                Capsule()
                    .fill(Color.wireAccent.opacity(0.28))
                    .frame(width: max(8, xHi90 - xLo90), height: 10)
                    .offset(x: xLo90)
                // 60% inner core interval
                Capsule()
                    .fill(Color.wireAccent.opacity(0.75))
                    .frame(width: max(6, xHi60 - xLo60), height: 10)
                    .offset(x: xLo60)
                // Zero-change reference hairline
                Rectangle()
                    .fill(Color.secondary.opacity(0.6))
                    .frame(width: 1, height: 18)
                    .offset(x: xZero)
                // Median dot
                Circle()
                    .fill(Color.primary)
                    .frame(width: 12, height: 12)
                    .overlay(Circle().stroke(Color(.systemBackground), lineWidth: 2))
                    .offset(x: xMed - 6)
            }
            .frame(maxHeight: .infinity)
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Compact Preview Row Embedded in Market Outlook (PulseDetail)

struct QuantOutlookStrip: View {
    let symbol: String
    @State private var store = QuantStore.shared
    @State private var showingQuant = false

    private var quantSymbol: String {
        QuantStore.symbols.contains(symbol) ? symbol : "SPY"
    }

    var body: some View {
        Section {
            Button { showingQuant = true } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Label("Quant distribution · \(quantSymbol)", systemImage: "waveform.path.ecg")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.wireAccent)
                        Spacer()
                        if let f = store.forecastBySymbol[quantSymbol] {
                            Text(f.hmm.regime.capitalized)
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(f.hmm.regime == "stress" ? .red : f.hmm.regime == "elevated" ? .orange : .green)
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                    if let f = store.forecastBySymbol[quantSymbol],
                       let d1 = f.horizons["1d"],
                       let q = d1.quantiles, q.count >= 9 {
                        let lo = d1.conformal?.lower ?? q[0]
                        let hi = d1.conformal?.upper ?? q[8]
                        HStack {
                            Text("1d 90%: \(String(format: "%+.2f%%", (exp(lo) - 1) * 100)) to \(String(format: "%+.2f%%", (exp(hi) - 1) * 100))")
                                .font(.subheadline.weight(.semibold))
                                .monospacedDigit()
                            Spacer()
                            if let vol = f.harRvJ.annualizedVol1DPct {
                                Text(String(format: "Vol %.1f%%", vol))
                                    .font(.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text("1DTE: \(f.options1Dte.selected.structure) · Tap for 1w/1m ranges, live expert weights, shadow e-values & settled scorecard")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("Tap to inspect 1d/1w/1m quantile bands, self-correction weights, and settled outcomes.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 2)
            }
            .buttonStyle(.plain)
        }
        .sheet(isPresented: $showingQuant) {
            QuantForecastView(initialSymbol: quantSymbol)
        }
        .task(id: quantSymbol) {
            guard !FinancialFreshnessPreview.active else { return }
            await store.refresh(symbol: quantSymbol)
        }
    }
}

// MARK: - Preview Fixture (matches live Mini Dec 1 settled payload)

private enum QuantPreviewData {
    static let forecast = QuantForecastResponse(
        symbol: "SPY",
        asOf: Date(),
        spot: 739.16,
        barFreshness: "closed",
        barObservedAt: Date(),
        vix: .init(level: 16.4, observedAt: Date(), freshness: "ok"),
        circuitBreakers: .init(halted: false, reasons: []),
        hmm: .init(probs: [0.45, 0.54, 0.01], regime: "elevated"),
        harRvJ: .init(status: "ok", sessionsUsed: 32, annualizedVol1DPct: 18.17, jumpRatio: 0.079),
        hawkes: .init(status: "ok", canonicalCount: 280, directionalFast: -0.89, volExpansionIntensity: 0.98),
        surface: .init(status: "ok", observedAt: Date(), atmIv1d: 0.172, straddleExpectedMovePct: 0.0086),
        horizons: [
            "1d": .init(targetSession: "2026-12-02", status: "ok", quantiles: [-0.0192, -0.014, -0.0087, -0.0038, 0.0001, 0.004, 0.0088, 0.0142, 0.0193], conformal: .init(method: "AgACI", lower: -0.0192, upper: 0.0193, conformalExpansion: 0), expertWeights: nil),
            "1w": .init(targetSession: "2026-12-08", status: "ok", quantiles: [-0.0437, -0.032, -0.0199, -0.0088, 0.0002, 0.009, 0.0202, 0.0325, 0.0440], conformal: .init(method: "CPTC_tauDACI", lower: -0.0493, upper: 0.0496, conformalExpansion: 0.0056), expertWeights: nil),
            "1m": .init(targetSession: "2026-12-31", status: "ok", quantiles: [-0.0871, -0.064, -0.0397, -0.0175, 0.0001, 0.0178, 0.0399, 0.0645, 0.0873], conformal: .init(method: "CPTC_tauDACI", lower: -0.0985, upper: 0.0987, conformalExpansion: 0.0114), expertWeights: nil),
        ],
        options1Dte: .init(entryWindowActive: false, selected: .init(structure: "SKIP", expectedEvOnRisk: 0, metaProbProfit: 1, contracts: 0, maxRiskTotalUsd: 0, vetoReasons: ["No candidate cleared EV, probability, spread, and veto gates"]))
    )

    static let status = QuantStatusResponse(
        symbol: "SPY",
        asOf: Date(),
        paperAccount: .init(equityUsd: 100_000, dailyPnlPct: 0, rolling10dDrawdownPct: 0, openRiskUsd: 0),
        selfCorrection: [
            "1d": .init(
                updatedAt: Date(),
                expertWeights: [
                    "har_rv_j_linear": 0.170,
                    "gbdt_catboost_mq": 0.170,
                    "gbdt_lgbm_q": 0.170,
                    "news_hawkes_specialist": 0.170,
                    "tsfm_prior": 0.170,
                    "SKIP": 0.150,
                ],
                skipThrottled: false,
                conformalCoverage: .init(method: "AgACI", updates: 1, empiricalHitRate: 1.0, consecutiveMisses: 0),
                adwinDrifts: 0
            )
        ],
        models: [
            .init(id: "mdl_f12d7a5439d06b8d", horizon: "1d", family: "gbdt_catboost_mq", version: "colab-cb", status: "shadow", eValue: 1.0, eCount: 0, createdAt: Date()),
            .init(id: "mdl_14d78b9bcccc7725", horizon: "1d", family: "gbdt_lgbm_q", version: "colab-lgb", status: "shadow", eValue: 1.0, eCount: 0, createdAt: Date()),
            .init(id: "mdl_a5038612999f41c6", horizon: "1w", family: "gbdt_lgbm_q", version: "colab-lgb", status: "shadow", eValue: 1.0, eCount: 0, createdAt: Date()),
            .init(id: "mdl_3d3c3b5e7d45dc7c", horizon: "1m", family: "gbdt_lgbm_q", version: "colab-lgb", status: "shadow", eValue: 1.0, eCount: 0, createdAt: Date()),
        ],
        recentOutcomes: [
            .init(forecastId: "SPY_1d_2026-12-01", horizon: "1d", targetSession: "2026-12-01", baselinePrice: 733.24, endpointPrice: 739.16, returnPct: 0.81, inInterval90: true, pinballLoss: 0.00207, winklerScore: 0.03601, conformal: .init(method: "AgACI", lower: -0.0180, upper: 0.0181, conformalExpansion: 0), quantiles: nil)
        ],
        recentDriftEvents: []
    )

    static let options = QuantOptionsResponse(
        symbol: "SPY",
        trades: [
            .init(id: "pt_SPY_2026-12-02", targetSession: "2026-12-02", structure: "SKIP", status: "vetoed", reason: "No candidate cleared spread and EV gates", expectedEvOnRisk: 0, maxRiskUsd: 0, realizedPnlUsd: nil, entryAt: Date()),
            .init(id: "pt_SPY_2026-12-01", targetSession: "2026-12-01", structure: "SKIP", status: "skipped", reason: "Abstained before Tuesday session", expectedEvOnRisk: 0, maxRiskUsd: 0, realizedPnlUsd: nil, entryAt: Date()),
        ]
    )
}
