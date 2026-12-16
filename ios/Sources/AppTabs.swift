import SwiftUI
import UIKit

enum AppTab: Hashable { case today, portfolio, ask, search }

/// The tab selection and what the reader was last looking at, so Ask can answer questions about it.
@Observable final class AppNavigator {
    static let shared = AppNavigator()
    var tab = AppTab.today
    private(set) var screens: [AppTab: AskContext] = [:]
    private(set) var lastBrowsed = AppTab.today
    private(set) var askReselections = 0

    /// The context Ask opens with: whatever was on screen in the tab the reader left.
    var askContext: AskContext { screens[lastBrowsed] ?? .markets }

    func setScreen(_ context: AskContext, for tab: AppTab) {
        guard screens[tab] != context else { return }
        screens[tab] = context
    }

    func select(_ next: AppTab) {
        if tab != .ask { lastBrowsed = tab } else if next == .ask { askReselections += 1 }
        guard tab != next else { return }
        tab = next
    }
}

private struct EmbeddedAskTab: View {
    @State private var navigator = AppNavigator.shared

    var body: some View {
        AskSheet(context: navigator.askContext, embedded: true)
    }
}

struct AppTabs: View {
    @State private var navigator = AppNavigator.shared
    private var selection: Binding<AppTab> { Binding(get: { navigator.tab }, set: { navigator.select($0) }) }

    var body: some View {
        TabView(selection: selection) {
            Tab(value: AppTab.today) {
                FeedView().environment(\.askTab, .today)
            } label: { outlined("Today", "star") }
            Tab(value: AppTab.portfolio) {
                PortfolioHome().environment(\.askTab, .portfolio)
            } label: { outlined("Portfolio", "chart.pie") }
            Tab(value: AppTab.ask) {
                EmbeddedAskTab()
            } label: { outlined("Ask", "text.bubble") }
            Tab(value: AppTab.search, role: .search) {
                MarketSearchTab().environment(\.askTab, .search)
            }
        }
        .environment(navigator)
        .environment(\.marketSearchTab, true)
        .task {
            // Preload Portfolio and Search tab data at launch so switching tabs opens immediately without layout jumps.
            async let searchWarmup: Void = MarketSearchSheet.preloadOverview()
            let snapshot = PortfolioStore.shared.snapshot
            if !snapshot.positions.isEmpty {
                async let options: Void = HeldOptionQuotes.shared.refresh(snapshot.positions)
                await PortfolioPerformance.shared.refresh(snapshot)
                await options
            }
            await searchWarmup
        }
    }

    /// The tab bar fills symbols by default; outlines match the Search tab's glyph and read like the system apps.
    private func outlined(_ title: String, _ symbol: String) -> some View {
        Label(title, systemImage: symbol).environment(\.symbolVariants, .none)
    }
}

private struct AskTabKey: EnvironmentKey { static let defaultValue = AppTab.today }

extension EnvironmentValues {
    var askTab: AppTab {
        get { self[AskTabKey.self] }
        set { self[AskTabKey.self] = newValue }
    }
}

private struct AsksAbout: ViewModifier {
    let context: AskContext
    @Environment(\.askTab) private var tab
    @State private var visible = false

    func body(content: Content) -> some View {
        content
            .onAppear { visible = true; AppNavigator.shared.setScreen(context, for: tab) }
            .onDisappear { visible = false }
            .onChange(of: context) { _, new in if visible { AppNavigator.shared.setScreen(new, for: tab) } }
    }
}

extension View {
    /// Tells Ask what this screen shows, so it can answer questions about it when the reader switches tabs.
    func asksAbout(_ context: AskContext) -> some View { modifier(AsksAbout(context: context)) }
}
