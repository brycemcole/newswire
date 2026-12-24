import SwiftUI
import UIKit

enum AppTab: Hashable { case today, portfolio, search }

/// The tab selection and what the reader is looking at in each tab, so Ask can answer questions about it.
@Observable final class AppNavigator {
    static let shared = AppNavigator()
    var tab = AppTab.today
    @ObservationIgnored private(set) var screens: [AppTab: AskContext] = [:]
    private(set) var dismissModalsCount = 0

    func setScreen(_ context: AskContext, for tab: AppTab) {
        guard screens[tab] != context else { return }
        screens[tab] = context
    }

    func select(_ next: AppTab) {
        guard tab != next else { return }
        if tab == .search { PageSearchState.shared.presented = false }
        tab = next
    }

    private func focusTodayForNavigation() async {
        dismissModalsCount += 1
        let switching = tab != .today
        select(.today)
        if switching {
            await Task.yield()
        }
    }

    func open(url: URL) {
        guard url.scheme == "newswire" || url.scheme == "newswire-beta" else { return }
        switch url.host() {
        case "portfolio":
            dismissModalsCount += 1
            select(.portfolio)
        case "quote":
            guard let raw = url.pathComponents.dropFirst().first, !raw.isEmpty else { return }
            let symbol = raw.removingPercentEncoding ?? raw
            Task { @MainActor in
                await focusTodayForNavigation()
                FeedStore.shared.path = NavigationPath([MarketSymbol(id: symbol.uppercased())])
            }
        case "data":
            guard let raw = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "token" })?.value else { return }
            let token = raw.hasPrefix("data:") ? raw : "data:" + raw
            guard let route = DataRoute(token: token) else { return }
            Task { @MainActor in
                await focusTodayForNavigation()
                FeedStore.shared.path = NavigationPath([route])
            }
        case "story":
            guard let id = url.pathComponents.dropFirst().first, !id.isEmpty else { return }
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let fallback = items.first(where: { $0.name == "url" })?.value.flatMap(URL.init(string:))
            let title = items.first(where: { $0.name == "title" })?.value
            Task { @MainActor in
                await focusTodayForNavigation()
                await FeedStore.shared.open(storyID: id, feed: .wire, fallback: fallback, fallbackTitle: title)
            }
        default: break
        }
    }

    func openNotification(userInfo info: [AnyHashable: Any]) {
        Task { @MainActor in
            if let rawRoute = info["data_route"] as? String, !rawRoute.isEmpty {
                let token = rawRoute.hasPrefix("data:") ? rawRoute : "data:" + rawRoute
                if let route = DataRoute(token: token) {
                    await focusTodayForNavigation()
                    FeedStore.shared.path = NavigationPath([route])
                    return
                }
            }
            if let rawSymbol = info["symbol"] as? String {
                let symbol = rawSymbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                if !symbol.isEmpty {
                    await focusTodayForNavigation()
                    FeedStore.shared.path = NavigationPath([MarketSymbol(id: symbol)])
                    return
                }
            }
            let id = info["id"] as? String
            let url = (info["url"] as? String).flatMap(URL.init(string:))
            let feed = FeedMode(rawValue: info["feed"] as? String ?? "") ?? .wire
            let aps = info["aps"] as? [AnyHashable: Any]
            let alert = aps?["alert"] as? [AnyHashable: Any]
            let title = (alert?["title"] as? String) ?? (alert?["body"] as? String)
            if (id != nil && !(id?.isEmpty ?? true)) || url != nil {
                await focusTodayForNavigation()
                await FeedStore.shared.open(storyID: id, feed: feed, fallback: url, fallbackTitle: title)
                return
            }
            if (aps?["thread-id"] as? String) == "proactive" {
                await focusTodayForNavigation()
                FeedStore.shared.path = NavigationPath([ProactiveAgentRoute()])
                return
            }
            if (info["market_session"] as? Bool) == true {
                await focusTodayForNavigation()
                FeedStore.shared.path = NavigationPath()
                return
            }
            await focusTodayForNavigation()
        }
    }
}

struct AppTabs: View {
    @State private var navigator = AppNavigator.shared
    private var selection: Binding<AppTab> { Binding(get: { navigator.tab }, set: { navigator.select($0) }) }

    init() { ProminentSearchTab.install }

    var body: some View {
        TabView(selection: selection) {
            Tab(value: AppTab.today) {
                FeedView().environment(\.askTab, .today)
            } label: { outlined("Today", "star") }
            Tab(value: AppTab.portfolio) {
                PortfolioHome().environment(\.askTab, .portfolio)
            } label: { outlined("Portfolio", "chart.pie") }
            Tab(value: AppTab.search, role: .search) {
                MarketSearchTab().environment(\.askTab, .search)
            }
        }
        // Don't add tabViewSearchActivation(.searchTabSelection): closing search would then restore the previous tab
        // instead of staying on Markets. ProminentSearchTab keeps the search field at the bottom without it.
        .environment(navigator)
        .environment(\.marketSearchTab, true)
        .onOpenURL { navigator.open(url: $0) }
        #if DEBUG
        .onAppear {
            if let index = CommandLine.arguments.firstIndex(of: "-tab"),
               let name = CommandLine.arguments.dropFirst(index + 1).first {
                switch name {
                case "portfolio": navigator.select(.portfolio)
                case "search": navigator.select(.search)
                default: navigator.select(.today)
                }
            }
            if let index = CommandLine.arguments.firstIndex(of: "-openURL"), let url = CommandLine.arguments.dropFirst(index + 1).first.flatMap(URL.init(string:)) {
                navigator.open(url: url)
            }
        }
        #endif
        .task {
            // Preload ChatHistory off the main thread immediately; warm secondary tabs shortly after first paint.
            await ChatHistory.shared.preload()
            do { try await Task.sleep(for: .milliseconds(600)) } catch { return }
            await FeedStore.warmAppData(quoteLimit: 3)
        }
    }

    /// The tab bar fills symbols by default; outlines match the Search tab's glyph and read like the system apps.
    private func outlined(_ title: String, _ symbol: String) -> some View {
        Label(title, systemImage: symbol).environment(\.symbolVariants, .none)
    }
}

/// SwiftUI gives a tab one role, so a search tab can't also be the prominent one: each TabView update clears UIKit's
/// `prominentTabIdentifier`, and Search then loses its field. While no tab is prominent, this makes it the search tab.
private enum ProminentSearchTab {
    static let install: Void = {
        guard #available(iOS 27.0, *) else { return }
        let selector = #selector(UITabBarController.setProminentTabIdentifier(_:animated:))
        guard let method = class_getInstanceMethod(UITabBarController.self, selector) else { return }
        typealias Setter = @convention(c) (UITabBarController, Selector, NSString?, Bool) -> Void
        let original = unsafeBitCast(method_getImplementation(method), to: Setter.self)
        let replacement: @convention(block) (UITabBarController, NSString?, Bool) -> Void = { controller, identifier, animated in
            let search = controller.tabs.first { $0 is UISearchTab }?.identifier
            original(controller, selector, identifier ?? search as NSString?, animated)
        }
        method_setImplementation(method, imp_implementationWithBlock(replacement))
    }()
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

    /// Runs `action` while the app is active and `tab` (when specified) is selected, without making the enclosing view observe tab changes.
    func tabActiveTask<ID: Equatable>(tab: AppTab?, id: ID, action: @escaping @MainActor () async -> Void) -> some View {
        background { TabActiveTaskHost(tab: tab, id: id, action: action) }
    }
}

private struct TabActiveTaskHost<ID: Equatable>: View {
    let tab: AppTab?
    let id: ID
    let action: @MainActor () async -> Void
    @State private var navigator = AppNavigator.shared
    @Environment(\.scenePhase) private var scenePhase

    private struct Trigger: Equatable {
        let active: Bool
        let id: ID
    }

    var body: some View {
        let active = scenePhase == .active && (tab == nil || navigator.tab == tab)
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .task(id: Trigger(active: active, id: id)) {
                guard active else { return }
                await action()
            }
    }
}
