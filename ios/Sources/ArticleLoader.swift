import Foundation

nonisolated enum ArticleQuality {
    enum Assessment: Sendable { case invalid, suspicious, usable }

    static func assess(_ text: String) -> Assessment {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return .invalid }
        let paragraphs = text.split(whereSeparator: \.isNewline).map(String.init)
        if paragraphs.contains(where: ArticleExtractor.looksLikeCode) { return .invalid }
        if text.contains(/^(?i)(access denied|access to this page has been denied|just a moment|verify you are human|enable javascript|please enable javascript|are you a robot|checking your browser)/) { return .invalid }
        if paragraphs.allSatisfy(ArticleExtractor.isBoilerplate) { return .invalid }
        if text.contains(/(?i)(subscribe to continue|subscribe to read|to continue reading|unlock this article|sign in to continue|remaining content is available)/) { return .suspicious }
        let words = text.split(whereSeparator: \.isWhitespace).count
        if text.count < 700 || words < 100 || paragraphs.count < 2 { return .suspicious }
        if text.hasSuffix("…") || text.hasSuffix("...") { return .suspicious }
        return .usable
    }
}

nonisolated enum ArticleLoader {
    /// Races direct extraction against the server extractor (hedged by `hedgeMs` on normal sites so fast
    /// direct fetches never hit the server, or immediately in parallel on JS-heavy `rendersFirst` sites).
    /// Hidden browser rendering is only used when `render` is true (e.g. explicit reload).
    static func load(
        render: Bool,
        rendersFirst: Bool,
        hedgeMs: Int = 350,
        fetch: @escaping @Sendable (Bool) async -> ArticleExtractor.Result?,
        rendered: @escaping @Sendable () async -> ArticlePage?,
        extracted: @escaping @Sendable () async -> ArticlePage? = { nil },
        onPartial: (@Sendable (ArticlePage) async -> Void)? = nil
    ) async -> ArticlePage? {
        var best: ArticlePage?
        func consider(_ candidate: ArticlePage?) {
            guard var candidate else { return }
            let image = candidate.image ?? best?.image
            let video = candidate.video ?? best?.video
            if ArticleQuality.assess(candidate.text) == .invalid { candidate.text = "" }
            if candidate.text.count > (best?.text.count ?? 0) || best == nil {
                candidate.image = image
                candidate.video = video
                best = candidate
            } else if var previous = best {
                previous.image = previous.image ?? image
                previous.video = previous.video ?? video
                best = previous
            }
        }

        // Phase 1: Hedged/parallel race between direct HTML fetch and server Defuddle extraction.
        let delayMs = rendersFirst ? 0 : max(0, hedgeMs)
        let raced: (best: ArticlePage?, direct: ArticleExtractor.Result?, usable: Bool) = await withTaskGroup(of: (isDirect: Bool, direct: ArticleExtractor.Result?, page: ArticlePage?).self) { group in
            group.addTask {
                let initial = await fetch(false)
                guard !Task.isCancelled else { return (true, nil, nil) }
                let page: ArticlePage? = if let initial, !rendersFirst || initial.targeted { ArticlePage(initial) } else { nil }
                return (true, initial, page)
            }
            group.addTask {
                if delayMs > 0 {
                    do { try await Task.sleep(for: .milliseconds(delayMs)) } catch { return (false, nil, nil) }
                }
                guard !Task.isCancelled else { return (false, nil, nil) }
                return (false, nil, await extracted())
            }

            var localBest: ArticlePage?
            var localDirect: ArticleExtractor.Result?
            for await (isDirect, directResult, candidate) in group {
                if isDirect { localDirect = directResult }
                if var cand = candidate {
                    let image = cand.image ?? localBest?.image
                    let video = cand.video ?? localBest?.video
                    let quality = ArticleQuality.assess(cand.text)
                    if quality == .usable {
                        cand.image = image
                        cand.video = video
                        cand.validated = true
                        group.cancelAll()
                        return (cand, localDirect, true)
                    }
                    if quality == .invalid { cand.text = "" }
                    if cand.text.count > (localBest?.text.count ?? 0) || localBest == nil {
                        cand.image = image
                        cand.video = video
                        localBest = cand
                        if let onPartial, !cand.text.isEmpty { await onPartial(cand) }
                    } else if var prev = localBest {
                        prev.image = prev.image ?? image
                        prev.video = prev.video ?? video
                        localBest = prev
                    }
                }
                // If direct fetch finished before the hedge timer expired with no usable content,
                // don't wait for the hedge sleep—cancel the sleeping server task and start it immediately.
                if isDirect && delayMs > 0 {
                    // The server task is still running/sleeping; let it finish naturally (at most `delayMs`).
                }
            }
            return (localBest, localDirect, false)
        }

        guard !Task.isCancelled else { return nil }
        consider(raced.best)
        if raced.usable {
            best?.validated = true
            return best
        }

        guard render else { return best }

        // Phase 2: Optional hidden WKWebView fallback (used for explicit reload or callers that request rendering).
        let browserPage = await rendered()
        if let browserPage, ArticleQuality.assess(browserPage.text) != .invalid,
           raced.direct?.complete != true, raced.direct?.targeted != true {
            best?.text = ""
        }
        consider(browserPage)
        guard !Task.isCancelled else { return nil }

        if ArticleQuality.assess(best?.text ?? "") != .usable {
            let retry = await fetch(true)
            guard !Task.isCancelled else { return nil }
            if let retry, !rendersFirst || retry.targeted,
               ArticleQuality.assess(browserPage?.text ?? "") == .invalid || retry.complete || retry.targeted {
                consider(ArticlePage(retry))
            }
        }

        if !(best?.text.isEmpty ?? true) { best?.validated = true }
        return best
    }
}
