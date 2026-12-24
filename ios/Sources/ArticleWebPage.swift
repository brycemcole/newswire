import SwiftUI
import WebKit

/// The publisher's own page, for stories whose text only a browser can load. The model reads the page as it stands on
/// screen, so it also picks up the article after the reader signs in or answers a check.
struct ArticleWebPage: UIViewRepresentable {
    let url: URL
    /// The page has something to show. The text often arrives before this, so the page need never appear.
    let onAppear: () -> Void
    let onArticle: (ArticlePage) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(story: url, onAppear: onAppear, onFailure: onFailure) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.applicationNameForUserAgent = RenderedPage.browserName
        configuration.allowsInlineMediaPlayback = true
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.load(URLRequest(url: url))
        context.coordinator.read(view, onArticle: onArticle)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.reading?.cancel()
        view.stopLoading()
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var reading: Task<Void, Never>?
        private let story: URL
        private var onAppear: (() -> Void)?
        private let onFailure: () -> Void
        /// Where the story's link led. Set once the reader follows a link, so another page is never taken for this story.
        private var article: String?

        init(story: URL, onAppear: @escaping () -> Void, onFailure: @escaping () -> Void) {
            self.story = story
            self.onAppear = onAppear
            self.onFailure = onFailure
        }

        func read(_ view: WKWebView, onArticle: @escaping (ArticlePage) -> Void) {
            reading = Task { [weak self, weak view] in
                let reader = RenderedPage.Reader()
                var sent = 0
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(sent == 0 ? 250 : 1500))
                    guard !Task.isCancelled, let self, let view else { return }
                    guard let url = view.url, !RenderedPage.isRedirect(url),
                          article == nil || url.path() == article || url.path() == story.path() else { continue }
                    if await reader.read(view, at: url), let page = reader.best, page.text.count > sent, !Task.isCancelled {
                        sent = page.text.count
                        onArticle(page)
                    }
                }
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            guard let onAppear else { return }
            self.onAppear = nil
            Task {
                try? await Task.sleep(for: .seconds(1))
                onAppear()
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if [.linkActivated, .formSubmitted].contains(action.navigationType), action.targetFrame?.isMainFrame != false,
               article == nil, let url = webView.url, !RenderedPage.isRedirect(url) { article = url.path() }
            return ["http", "https", "about", "blob", "data"].contains(action.request.url?.scheme?.lowercased() ?? "") ? .allow : .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            webView.load(action.request)
            return nil
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
            if (error as? URLError)?.code != .cancelled, webView.url == nil || webView.backForwardList.currentItem == nil { onFailure() }
        }
    }
}
