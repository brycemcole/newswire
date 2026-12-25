import SwiftUI

struct PortfolioPositionDetail: View {
    let position: Position
    var store = PortfolioStore.shared

    private var current: Position {
        store.snapshot.positions.first { $0.id == position.id } ?? position
    }

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(current.symbol).font(.headline).textSelection(.enabled)
                    if let name = current.name { Text(name).font(.subheadline).foregroundStyle(.secondary) }
                    Text(current.account).font(.caption).foregroundStyle(.secondary)
                }
            }
            Section {
                PositionCard(symbol: current.symbol, position: current, spot: nil, store: store, requestsOptionQuote: false)
                if store.snapshot.isStale(current.itemID) {
                    Text("Not synced · cached").font(.caption).foregroundStyle(.orange)
                }
            } header: {
                Text("Position")
            } footer: {
                Text("Brokerage-reported values. Unrealized gain ≠ daily change; plan funds may lack public quotes.")
            }
        }
        .navigationTitle("Position & cost")
        .navigationBarTitleDisplayMode(.inline)
    }
}
