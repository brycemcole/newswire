# Newswire

A personal market news wire and portfolio tracker for iOS (plus a Cloudflare Workers + D1 backend). I wanted a fast, terminal-inspired feed that pulls market, macro, earnings, and policy headlines on a schedule, ranks what actually matters for the day, and ties stories directly to real quotes and my holdings.

The iOS app has a live wire feed, interactive intraday and overnight stock charts, options and filings views, portfolio tracking, and an Ask sheet for digging into a story or ticker. Alerts and market data stay grounded in real sources rather than invented numbers.

<p>
  <img src="docs/screenshots/wire-dark.png" width="240" alt="Newswire today wire" />
  <img src="docs/screenshots/quote-detail.png" width="240" alt="Newswire stock quote" />
  <img src="docs/screenshots/portfolio-dark.png" width="240" alt="Newswire portfolio" />
</p>

## Shake to report

Shake the phone anywhere in the app to send a bug report or feature request. The sheet attaches a screenshot of the current screen, takes up to three more from Photos, and sends them with the app version, build, iOS version and device model to `POST /v1/feedback` (reader session; JPEGs under 1 MB each, at most four). Reports wait in D1 (`feedback`, `feedback_images`) with status `new`.

On the Mini, `newswire-feedback.timer` runs `scripts/feedback/run.mjs` every two minutes. It claims one report (`new` → `working`, so two runs never take the same one), writes the screenshots to `~/.cache/newswire-feedback`, makes a worktree of `origin/main` in `~/feedback`, and runs `claude -p` on it (`NEWSWIRE_FIX_AGENT=codex` uses `codex exec` instead). If the agent changed files, it commits them on `feedback/<kind>-<id>`, pushes, opens a draft PR, marks the report `done` with the PR link and pushes a notification to the phone that sent it. No changes or an error mark it `failed` with the agent's explanation. The agent cannot build iOS on Linux, so SwiftUI changes are only checked by the PR's CI job.

If `~/.config/newswire/asc.json` (`key_id`, `issuer_id`) and `asc-key.p8` exist, the same run also imports TestFlight's own screenshot feedback into the queue.

Setup on the Mini: a fine-grained GitHub token for this repository with Contents and Pull requests read/write in `~/.config/newswire/github-token` (mode 600), `claude` (or `codex`) signed in, then copy the two units from `scripts/feedback/` to `~/.config/systemd/user/` and `systemctl --user enable --now newswire-feedback.timer`. Logs: `journalctl --user -u newswire-feedback`.

## Known limitations

- Production is a private, authenticated service.
- The outlook is experimental and confidence-gated, not a validated probability or expected return. The repository includes settled-outcome regression fixtures and chronological split/gating code, but no held-out probability-calibration dataset or completed new out-of-sample performance run. See [RESEARCH.md](RESEARCH.md) and [MARKET_PULSE.md](MARKET_PULSE.md).
- Market inputs can be delayed, stale, incomplete, or unavailable. A successful fetch does not establish freshness, and generated analysis can be wrong; it is not investment advice.
- The hosted AI path needs a separately running worker and provider credentials (a DeepSeek key or the configured OpenCode Go fallback). Its in-memory jobs expire after 85 seconds; an API deployment alone does not run the host-side monitor or AI worker.
- The native iOS reader requires Xcode and separate signing/distribution. Portfolio sync additionally requires Plaid credentials; the web preview does not emulate it.
