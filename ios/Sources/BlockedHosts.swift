import Foundation
nonisolated enum BlockedHosts {
    private static let known = ["seekingalpha.com"]
    private static let key = "blockedArticleHosts"
    private static let retry: TimeInterval = 24 * 3600
    private static let wall = #"press (&|and) hold|confirm you are a human|verify (that )?you are (a )?human|are you a robot|access to this page has been denied|checking (if the site connection is secure|your browser)|enable javascript and cookies to continue|px-captcha"#

    static func contains(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        if known.contains(where: { host == $0 || host.hasSuffix("." + $0) }) { return true }
        let until = (UserDefaults.standard.dictionary(forKey: key)?[host] as? Double) ?? 0
        return until > Date.now.timeIntervalSince1970
    }

    static func mark(_ url: URL) {
        guard let host = url.host()?.lowercased() else { return }
        let now = Date.now.timeIntervalSince1970
        var hosts = (UserDefaults.standard.dictionary(forKey: key) as? [String: Double] ?? [:]).filter { $0.value > now }
        hosts[host] = now + retry
        UserDefaults.standard.set(hosts, forKey: key)
    }

    static func isWall(_ text: String) -> Bool {
        text.range(of: wall, options: [.regularExpression, .caseInsensitive]) != nil
    }
}
