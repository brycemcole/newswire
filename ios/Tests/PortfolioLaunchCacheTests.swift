import Foundation
import Testing
@testable import Newswire

private actor OptionFeedStub {
    var calls = 0
    var handler: @Sendable (String, OptionDetail) throws -> OptionQuote?

    init(handler: @escaping @Sendable (String, OptionDetail) throws -> OptionQuote?) {
        self.handler = handler
    }

    func fetch(symbol: String, option: OptionDetail) throws -> OptionQuote? {
        calls += 1
        return try handler(symbol, option)
    }

    func count() -> Int { calls }
}

@MainActor
private final class LaunchQuoteStub {
    var now: Date
    var calls = 0
    var replies: [Result<[MarketQuote], Error>] = []

    init(now: Date) { self.now = now }

    func fetch(_ symbols: [String]) throws -> [MarketQuote] {
        calls += 1
        return try replies.removeFirst().get()
    }
}

@MainActor
struct PortfolioLaunchCacheTests {
    private func date(_ iso: String) -> Date { ISO8601DateFormatter().date(from: iso)! }

    private func stockQuote(_ symbol: String, price: Double, change: Double, observed: Date) throws -> MarketQuote {
        let time = Int(observed.timeIntervalSince1970)
        let prev = price - change
        let pct = prev > 0 ? change / prev * 100 : 0
        let data = Data("""
        {"symbol":"\(symbol)","quoteType":"EQUITY","regularMarketPrice":\(price),"regularMarketTime":\(time),
         "regularMarketChange":\(change),"regularMarketChangePercent":\(pct),"regularMarketPreviousClose":\(prev),"marketState":"REGULAR"}
        """.utf8)
        return try #require(MarketQuote(JSONDecoder().decode(YValue.self, from: data)))
    }

    private func optionQuote(bid: Double, ask: Double, last: Double, change: Double?, traded: Date, underlying: Double = 700, state: String = "REGULAR") -> OptionQuote {
        OptionQuote(bid: bid, ask: ask, last: last, lastTrade: traded, change: change, yahooVolatility: 0.35,
                    regular: underlying, pre: nil, post: nil, marketState: state)
    }

    private func callPosition(id: String = "a|gev-call", symbol: String = "GEV", strike: Double = 700, value: Double = 1800) -> Position {
        Position(id: id, itemID: "a", institution: "Robinhood", account: "Individual", symbol: symbol, name: "\(symbol) Call",
                 option: OptionDetail(isCall: true, strike: strike, expiration: Date.now.addingTimeInterval(30 * 86_400), contracts: 2),
                 quantity: 200, price: value / 200, value: value, reportedCost: 1500)
    }

    private func sharePosition(symbol: String = "NVDA", quantity: Double = 10, value: Double = 1800) -> Position {
        Position(id: "a|\(symbol)", itemID: "a", institution: "Robinhood", account: "Individual", symbol: symbol, name: symbol,
                 option: nil, quantity: quantity, price: value / quantity, value: value, reportedCost: 1500)
    }

    @Test func marketBoardRestoresQuotesSynchronouslyAndPreservesFetchTime() async throws {
        let namespace = "test-board-\(UUID().uuidString)"
        defer {
            DiskCache.remove(namespace: namespace, key: "quotes")
            DiskCache.remove(namespace: namespace, key: "snapshot")
        }

        let t0 = date("2026-10-19T15:00:00Z")
        let feed1 = LaunchQuoteStub(now: t0)
        feed1.replies = [.success([try stockQuote("NVDA", price: 185, change: 5, observed: t0)])]
        let board1 = MarketBoard(fetchQuotes: { try feed1.fetch($0) }, fetchSparks: { _ in [:] }, clock: { feed1.now }, cacheNamespace: namespace)
        await board1.refresh(quotes: ["NVDA"], sparks: [])

        // Simulate cold restart 2 minutes later: cached quote is immediately available, yet still stale for refresh.
        let t1 = t0.addingTimeInterval(120)
        let feed2 = LaunchQuoteStub(now: t1)
        feed2.replies = [.failure(URLError(.notConnectedToInternet))]
        let board2 = MarketBoard(fetchQuotes: { try feed2.fetch($0) }, fetchSparks: { _ in [:] }, clock: { feed2.now }, cacheNamespace: namespace)

        #expect(board2.quotes["NVDA"]?.price == 185)
        #expect(board2.quotes["NVDA"]?.observedAt == t0)

        await board2.refresh(quotes: ["NVDA"], sparks: [])
        #expect(feed2.calls == 1)
        #expect(board2.quoteStatus["NVDA"] == .failed)
        #expect(board2.freshness(of: "NVDA", now: t1) == .unavailable)
    }

    @Test func heldOptionQuotesRestoresSynchronouslyAndRefreshesAcrossSession() async throws {
        let namespace = "test-options-\(UUID().uuidString)"
        defer { DiskCache.remove(namespace: namespace, key: "quotes") }

        let call = callPosition()
        let t0 = date("2026-10-19T15:00:00Z")
        let saved = optionQuote(bid: 9.9, ask: 10.1, last: 10, change: 1.5, traded: t0)
        let stub1 = OptionFeedStub { _, _ in saved }
        let held1 = HeldOptionQuotes(fetchQuote: { try await stub1.fetch(symbol: $0, option: $1) }, clock: { t0 }, cacheNamespace: namespace)
        await held1.refresh([call])
        #expect(held1.quotes[call.id] == saved)
        #expect(held1.fetchedAt == t0)

        // Same session within maxAge: restores synchronously and skips re-fetch.
        let t1 = t0.addingTimeInterval(10)
        let unusedUpdate = optionQuote(bid: 10.9, ask: 11.1, last: 11, change: 2.5, traded: t1)
        let stub2 = OptionFeedStub { _, _ in unusedUpdate }
        let held2 = HeldOptionQuotes(fetchQuote: { try await stub2.fetch(symbol: $0, option: $1) }, clock: { t1 }, cacheNamespace: namespace)
        #expect(held2.quotes[call.id] == saved)
        #expect(held2.fetchedAt == t0)
        await held2.refresh([call])
        #expect(await stub2.count() == 0)

        // Next trading day: must refresh even when maxAge is longer than the elapsed gap.
        let nextDay = date("2026-10-20T15:00:00Z")
        let updated = optionQuote(bid: 10.9, ask: 11.1, last: 11, change: 2.5, traded: nextDay)
        let stub3 = OptionFeedStub { _, _ in updated }
        let held3 = HeldOptionQuotes(fetchQuote: { try await stub3.fetch(symbol: $0, option: $1) }, clock: { nextDay }, cacheNamespace: namespace)
        #expect(held3.quotes[call.id] == saved)
        await held3.refresh([call], maxAge: 7 * 86_400)
        #expect(await stub3.count() == 1)
        #expect(held3.quotes[call.id] == updated)
        #expect(held3.fetchedAt == nextDay)
    }

    @Test func heldOptionQuotesHandlesTotalFailurePartialFailureAndClear() async throws {
        let namespace = "test-options-fail-\(UUID().uuidString)"
        defer { DiskCache.remove(namespace: namespace, key: "quotes") }

        let callA = callPosition(id: "a|gev-700", strike: 700, value: 1800)
        let callB = callPosition(id: "a|gev-710", strike: 710, value: 900)
        let t0 = date("2026-10-19T15:00:00Z")
        let qA = optionQuote(bid: 9.9, ask: 10.1, last: 10, change: 1, traded: t0)
        let qB = optionQuote(bid: 4.9, ask: 5.1, last: 5, change: 0.5, traded: t0)

        let seed = OptionFeedStub { _, opt in opt.strike == 700 ? qA : qB }
        let held1 = HeldOptionQuotes(fetchQuote: { try await seed.fetch(symbol: $0, option: $1) }, clock: { t0 }, cacheNamespace: namespace)
        await held1.refresh([callA, callB])

        // Total network failure: drops in-memory quotes back to synced values, keeps original fetchedAt and disk cache.
        let t1 = t0.addingTimeInterval(60)
        let offline = OptionFeedStub { _, _ in throw URLError(.notConnectedToInternet) }
        let held2 = HeldOptionQuotes(fetchQuote: { try await offline.fetch(symbol: $0, option: $1) }, clock: { t1 }, cacheNamespace: namespace)
        #expect(held2.quotes.count == 2)
        await held2.refresh([callA, callB])
        #expect(held2.quotes.isEmpty)
        #expect(held2.fetchedAt == t0)

        // Next launch still restores the last successful quotes before trying again, and partial failure drops only the failed contract.
        let qA2 = optionQuote(bid: 10.4, ask: 10.6, last: 10.5, change: 1.5, traded: t1)
        let partial = OptionFeedStub { _, opt in
            if opt.strike == 700 { return qA2 }
            throw URLError(.timedOut)
        }
        let held3 = HeldOptionQuotes(fetchQuote: { try await partial.fetch(symbol: $0, option: $1) }, clock: { t1 }, cacheNamespace: namespace)
        #expect(held3.quotes[callA.id] == qA)
        #expect(held3.quotes[callB.id] == qB)
        await held3.refresh([callA, callB])
        #expect(held3.quotes[callA.id] == qA2)
        #expect(held3.quotes[callB.id] == nil)
        #expect(held3.fetchedAt == t1)

        // Closing all options clears persisted cache so removed contracts do not reappear on launch.
        await held3.refresh([])
        #expect(held3.quotes.isEmpty)
        #expect(held3.fetchedAt == nil)
        let held4 = HeldOptionQuotes(fetchQuote: { try await partial.fetch(symbol: $0, option: $1) }, clock: { t1 }, cacheNamespace: namespace)
        #expect(held4.quotes.isEmpty)
        #expect(held4.fetchedAt == nil)
    }

    @Test func restartedStoresReproduceExactLastPortfolioBalanceOnFrameZero() async throws {
        let boardNamespace = "test-relaunch-board-\(UUID().uuidString)"
        let optionNamespace = "test-relaunch-options-\(UUID().uuidString)"
        defer {
            DiskCache.remove(namespace: boardNamespace, key: "quotes")
            DiskCache.remove(namespace: boardNamespace, key: "snapshot")
            DiskCache.remove(namespace: optionNamespace, key: "quotes")
        }

        let now = date("2026-10-19T15:00:00Z")
        let stock = sharePosition(symbol: "NVDA", quantity: 10, value: 1800)
        let call = callPosition(id: "a|gev-call", symbol: "GEV", strike: 700, value: 1800)
        let snapshot = PortfolioSnapshot(positions: [stock, call], cashByItem: ["a": 400], updated: now)

        let feed = LaunchQuoteStub(now: now)
        feed.replies = [.success([
            try stockQuote("NVDA", price: 185, change: 5, observed: now),
            try stockQuote("GEV", price: 702, change: 2, observed: now),
        ])]
        let liveOption = optionQuote(bid: 9.9, ask: 10.1, last: 10, change: 1.5, traded: now, underlying: 702)
        let optStub = OptionFeedStub { _, _ in liveOption }

        let board1 = MarketBoard(fetchQuotes: { try feed.fetch($0) }, fetchSparks: { _ in [:] }, clock: { feed.now }, cacheNamespace: boardNamespace)
        let held1 = HeldOptionQuotes(fetchQuote: { try await optStub.fetch(symbol: $0, option: $1) }, clock: { now }, cacheNamespace: optionNamespace)
        await board1.refresh(quotes: ["NVDA", "GEV"], sparks: [])
        await held1.refresh(snapshot.positions)

        let rowsBefore = PositionMoversCard.rows(positions: snapshot.positions, quotes: board1.quotes, options: held1.quotes, now: now, snapshot: snapshot)
        let valueBefore = snapshot.totalValue + LiveDayChange.adjustment(rowsBefore, positions: snapshot.positions)
        // 400 cash + 10*185 NVDA + 200*10 GEV call = 4250 (vs 4000 raw synced snapshot)
        #expect(valueBefore == 4250)

        // Fresh instances representing cold launch before any refresh runs.
        let board2 = MarketBoard(fetchQuotes: { _ in throw URLError(.notConnectedToInternet) }, fetchSparks: { _ in [:] }, clock: { now }, cacheNamespace: boardNamespace)
        let held2 = HeldOptionQuotes(fetchQuote: { _, _ in throw URLError(.notConnectedToInternet) }, clock: { now }, cacheNamespace: optionNamespace)

        let rowsAfter = PositionMoversCard.rows(positions: snapshot.positions, quotes: board2.quotes, options: held2.quotes, now: now, snapshot: snapshot)
        let valueAfter = snapshot.totalValue + LiveDayChange.adjustment(rowsAfter, positions: snapshot.positions)
        #expect(valueAfter == valueBefore)
    }
}
