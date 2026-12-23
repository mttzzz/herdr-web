# Journal

One line per event: releases, decisions, incidents; newest last. What changed for users is in [CHANGELOG.md](../CHANGELOG.md).

- 2026-08-04 — Proof of concept: one real herdr client per browser tab in a Bun PTY, shown by xterm.js over a WebSocket; input bar with uploads pasted as one absolute path each, copy-on-select, touch scrolling; xterm.js 5.5 → 6.0.
- 2026-08-04 — ghostty-web 0.4.0 and wterm 0.3.2 tried as replacements for xterm.js and rejected: neither reports the mouse (details in [AGENTS.md](../AGENTS.md#decisions)).
- 2026-08-08 — Long press = right-click on touch screens.
- 2026-08-11 — herdr commands resolved by physical key: shortcuts work with non-Latin keyboard layouts.
- 2026-08-13 — Links printed in panes are clickable.
- 2026-08-23 — Kitty graphics from panes drawn over the terminal grid.
- 2026-09-16 — Images become operations: a Kitty parser on the server, one canvas on the page. `HERDR_WEB_AUTH=off` for networks you control.
- 2026-10-01 — Pixels outlive the herdr image id that showed them, so a returning image costs a reference instead of a re-send; new pixels travel as PNG, not raw RGBA.
- 2026-10-06 — Protocol v3: pixels fetched over HTTP by content hash, PNG encoded on a worker thread. A tab keeps its herdr client across reloads and dropped sockets (resume, snapshots, flow control). Workaround for the glyph-atlas bug of `@xterm/addon-webgl` 0.19.0.
- 2026-10-07 — Streaming SVG figures no longer blink: one batch of image operations per herdr frame. 1.0.0, the first public release; the history before it is not public.
- 2026-11-22 — An out-of-memory killer ended the server, and it stayed down for almost four hours: herdr does not supervise what a plugin's startup hook leaves running. Added the `watchdog` action and a systemd timer.
- 2026-12-13 — Rules for contributors and coding agents collected in AGENTS.md; this journal started.
- 2026-12-21 — Bun 1.5.0: CI pinned to it (was `latest`); `bun lint`, `bun fmt` and `bun check` join `bun test`, configured in bunfig.toml and tsconfig.json; `@types/bun` is the one dev dependency and the build step leaves it out (`--production`). The runtime minimum stays Bun 1.3.5.
- 2026-12-22 — A tab reloaded 4 columns narrower showed herdr's rows broken in two, and reloading did not help: the headless screen on the server kept the cells past the new edge (xterm.js keeps whole rows on the alternate screen), and every snapshot sent them. The rows are now cut off at the new edge, a resize applies in stream order, and a grid the page reports in `metrics` resizes as well.
- 2026-12-23 — File downloads, the first outside contribution ([#4](https://github.com/mttzzz/herdr-web/pull/4)): a file browser on the page, limited to `HERDR_WEB_DOWNLOAD_ROOTS`.
- 2026-12-23 — HTTP long polling for networks that block WebSocket ([#2](https://github.com/mttzzz/herdr-web/pull/2)). A seat now talks to a `Conn`, which a WebSocket and an HTTP session both implement.
- 2026-12-23 — One set of checks: the shared lint rules (`oxlint.base.json`) and format replace bunfig.toml, the tests move from JavaScript to TypeScript, the page is typed in JSDoc, and `bun run check` runs everything. Typing the tests showed five promises nobody waited for.
