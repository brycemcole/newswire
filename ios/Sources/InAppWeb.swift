import SafariServices
import SwiftUI
import UIKit

@MainActor
enum InAppWeb {
    static func handle(_ url: URL) -> OpenURLAction.Result {
        guard isWeb(url) else { return .systemAction }
        open(url)
        return .handled
    }

    static func open(_ url: URL) {
        guard isWeb(url) else {
            UIApplication.shared.open(url)
            return
        }
        guard let window = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .flatMap(\.windows)
            .first(where: \.isKeyWindow),
              var top = window.rootViewController else { return }
        while let presented = top.presentedViewController, !presented.isBeingDismissed {
            top = presented
        }
        if let story = FeedStore.shared.stories.first(where: { $0.url == url }) {
            let controller = UIHostingController(rootView: StoryWebCover(story: story) { [weak top] in top?.dismiss(animated: false) })
            controller.modalPresentationStyle = .overFullScreen
            controller.view.backgroundColor = .clear
            top.present(controller, animated: false)
        } else {
            top.present(page(url), animated: true)
        }
    }

    fileprivate static func page(_ url: URL) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.entersReaderIfAvailable = true
        return SFSafariViewController(url: url, configuration: configuration)
    }

    private static func isWeb(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "")
    }
}

/// Safari reports its close button to an embedded page only when SwiftUI presents that page, so this clear layer does the presenting.
private struct StoryWebCover: View {
    let story: Story
    let finished: () -> Void
    @State private var isOpen = false

    var body: some View {
        Color.clear
            .onAppear { isOpen = true }
            .fullScreenCover(isPresented: $isOpen, onDismiss: finished) { StoryWebPage(story: story) { isOpen = false } }
    }
}

/// The publisher's page, with how far the story could still move its stock when that is more than usual.
private struct StoryWebPage: View {
    let story: Story
    let close: () -> Void
    @State private var impact = StoryImpactStore()
    @State private var showingImpact = false

    var body: some View {
        VStack(spacing: 0) {
            EmbeddedPage(url: story.url, close: close).ignoresSafeArea()
            if let found = impact.impact, found.status == "ok", found.isEvent, found.isUnusual, let symbol = found.symbol, let range = found.range80 {
                Button { showingImpact = true } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("±\(range.pct.formatted(.number.precision(.fractionLength(1))))%").font(.headline).monospacedDigit()
                        Text("\(symbol) by \(found.day) close").font(.subheadline).foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.up").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 20).frame(minHeight: 52).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .overlay(alignment: .top) { Divider() }
                .accessibilityLabel("Possible move: plus or minus \(range.pct.formatted(.number.precision(.fractionLength(1)))) percent for \(symbol) by \(found.day) close")
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.2), value: impact.impact?.status)
        .task { await impact.follow(.story(story.id)) }
        .sheet(isPresented: $showingImpact) {
            ScrollView { StoryImpactCard(impact.impact).padding(20) }
                .scrollEdgeEffectStyle(.soft, for: .all)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }
}

private struct EmbeddedPage: UIViewControllerRepresentable {
    let url: URL
    let close: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(close: close) }
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let controller = InAppWeb.page(url)
        controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}

    final class Coordinator: NSObject, SFSafariViewControllerDelegate {
        let close: () -> Void
        init(close: @escaping () -> Void) { self.close = close }
        func safariViewControllerDidFinish(_ controller: SFSafariViewController) { close() }
    }
}
