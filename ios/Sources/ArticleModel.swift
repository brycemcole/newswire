import Foundation
import WebKit

/// Finds the article in a page's HTML with the trained model the crawler also uses (scripts/crawler/article).
/// It runs in one hidden web view of its own, because WebKit is the only place iOS compiles WebAssembly. Page HTML
/// is handed over as a string and parsed as text, so nothing from the page ever runs here.
final class ArticleModel: NSObject, WKNavigationDelegate {
    static let shared = ArticleModel()
    private static let home = URL(string: "newswire-article://app/")!

    private var view: WKWebView?
    private var starting: Task<WKWebView?, Never>?
    private var loaded: Reply<Bool>?

    /// The article's paragraphs, empty when the page has none, or nil when the model could not run.
    func paragraphs(in html: String) async -> [String]? {
        guard !html.isEmpty, let view = await ready() else { return nil }
        let found: [String]? = await Reply.wait(3) { reply in
            view.callAsyncJavaScript("return (await import('./page.mjs')).paragraphs(html)", arguments: ["html": html], in: nil, in: .page) { result in
                reply.send((try? result.get()) as? [String])
            }
        }
        if found == nil, self.view === view { stop() }
        return found
    }

    private func ready() async -> WKWebView? {
        if let view { return view }
        if let starting { return await starting.value }
        let task = Task { await start() }
        starting = task
        view = await task.value
        starting = nil
        return view
    }

    private func start() async -> WKWebView? {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.inactiveSchedulingPolicy = .none
        configuration.setURLSchemeHandler(ArticleModelFiles(), forURLScheme: "newswire-article")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        let opened = await Reply.wait(5) { reply in
            loaded = reply
            view.load(URLRequest(url: Self.home))
        }
        loaded = nil
        return opened == true ? view : nil
    }

    private func stop() {
        view = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded?.send(true) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { loaded?.send(nil) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { loaded?.send(nil) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded?.send(nil)
        if webView === view { stop() }
    }
}

/// One answer from WebKit, or nil if it has not come in time.
private final class Reply<Value: Sendable> {
    private var waiting: CheckedContinuation<Value?, Never>?

    func send(_ value: Value?) {
        waiting?.resume(returning: value)
        waiting = nil
    }

    static func wait(_ seconds: Double, _ ask: (Reply) -> Void) async -> Value? {
        let reply = Reply()
        let timeout = Task {
            try? await Task.sleep(for: .seconds(seconds))
            reply.send(nil)
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { continuation in
            reply.waiting = continuation
            ask(reply)
        }
    }
}

/// Serves the model's files from the app bundle.
private final class ArticleModelFiles: NSObject, WKURLSchemeHandler {
    private static let types = ["html": "text/html", "mjs": "text/javascript", "wasm": "application/wasm"]
    private static let page = Data("<!doctype html>".utf8)

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let url = task.request.url!, name = url.lastPathComponent
        let folder = Bundle.main.resourceURL!.appending(path: "article")
        guard let data = name == "/" ? Self.page : try? Data(contentsOf: folder.appending(path: name)) else {
            return task.didFailWithError(URLError(.fileDoesNotExist))
        }
        let type = Self.types[name == "/" ? "html" : url.pathExtension] ?? "application/octet-stream"
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": type])!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}
