import Foundation

nonisolated enum ArticleQuality {
    enum Assessment: Sendable { case invalid, suspicious, usable }

    /// The publisher cut the article off here until the reader signs in, so it is left to its own page.
    static func needsSignIn(_ text: String) -> Bool {
        text.contains("log into your Times account") || text.contains("Want all of The Times?")
    }

    static func assess(_ text: String) -> Assessment {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !needsSignIn(text) else { return .invalid }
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
    /// Races direct extraction against the server extractor, which starts after `hedgeMs` or as soon as the direct
    /// result turns out not to be usable (and immediately in parallel on JS-heavy `rendersFirst` sites).
    /// Hidden browser rendering is only used when `render` is true (e.g. explicit reload).
    static func load(
        render: Bool,
        rendersFirst: Bool,
        hedgeMs: Int = 1000,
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
            let title = candidate.title ?? best?.title
            if ArticleQuality.assess(candidate.text) == .invalid { candidate.text = "" }
            if candidate.text.count > (best?.text.count ?? 0) || best == nil {
                candidate.image = image
                candidate.video = video
                candidate.title = title
                best = candidate
            } else if var previous = best {
                previous.image = previous.image ?? image
                previous.video = previous.video ?? video
                previous.title = previous.title ?? title
                best = previous
            }
        }

        // Phase 1: Hedged/parallel race between direct HTML fetch and server Defuddle extraction.
        let delayMs = rendersFirst ? 0 : max(0, hedgeMs)
        let (hedge, server) = AsyncStream.makeStream(of: Void.self)
        let raced: (best: ArticlePage?, direct: ArticleExtractor.Result?, usable: Bool) = await withTaskGroup(of: (isDirect: Bool, direct: ArticleExtractor.Result?, page: ArticlePage?).self) { group in
            group.addTask {
                let initial = await fetch(false)
                guard !Task.isCancelled else { return (true, nil, nil) }
                let page: ArticlePage? = if let initial, !rendersFirst || initial.targeted { ArticlePage(initial) } else { nil }
                return (true, initial, page)
            }
            group.addTask {
                if delayMs > 0 {
                    let timer = Task { try? await Task.sleep(for: .milliseconds(delayMs)); server.finish() }
                    for await _ in hedge {}
                    timer.cancel()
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
                    let title = cand.title ?? localBest?.title
                    let quality = ArticleQuality.assess(cand.text)
                    if quality == .usable {
                        cand.image = image
                        cand.video = video
                        cand.title = title
                        cand.validated = true
                        group.cancelAll()
                        return (cand, localDirect, true)
                    }
                    if quality == .invalid { cand.text = "" }
                    if cand.text.count > (localBest?.text.count ?? 0) || localBest == nil {
                        cand.image = image
                        cand.video = video
                        cand.title = title
                        localBest = cand
                        if let onPartial, !cand.text.isEmpty { await onPartial(cand) }
                    } else if var prev = localBest {
                        prev.image = prev.image ?? image
                        prev.video = prev.video ?? video
                        prev.title = prev.title ?? title
                        localBest = prev
                    }
                }
                // The direct result was not usable, so there is nothing left to wait for.
                if isDirect { server.finish() }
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
