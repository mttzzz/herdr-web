# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- **Downloads.** A button next to the paperclip opens a file browser at the focused pane's working directory and saves files from the herdr machine to your device. `HERDR_WEB_DOWNLOAD_ROOTS` sets what it can reach (your home directory by default; `off` removes the feature). By [@JinnanDuan](https://github.com/JinnanDuan) in [#4](https://github.com/mttzzz/herdr-web/pull/4).
- **HTTP long polling.** On a network that blocks WebSocket the page now falls back to plain HTTP requests on its own, with the same terminal, images, tab takeover and resume; `?transport=http` forces it. The fallback is remembered for 24 hours, and `HERDR_WEB_HTTP_TRANSPORT=off` removes it. By [@JinnanDuan](https://github.com/JinnanDuan) in [#2](https://github.com/mttzzz/herdr-web/pull/2).
- **Watchdog.** herdr starts the server once and does not supervise it, so a server killed by an out-of-memory killer stayed down until herdr restarted. The new `watchdog` action (`web-ctl.sh watchdog`) starts it again when its PID file is there and `/health` does not answer within 10 seconds, killing a hung one first; a server stopped with `stop` is left alone. `systemd/herdr-web-watchdog.{service,timer}` run it every minute through herdr on Linux; see *Supervision* in the README.

### Changed

- The plugin's build step installs the runtime dependencies only (`bun install --production`).
- Development: `bun run check` runs the format, lint and type checks (built into Bun 1.5) and the tests, and CI runs the same on Bun 1.5.0. The page and the tests are type-checked too.

### Fixed

- A tab that came back narrower (a reload, or a reconnect that needed the whole screen) showed every row of herdr broken in two, its last columns on a line of their own, and reloading again did not help: the server's copy of the screen kept the cells past the new right edge and sent them with every snapshot.
- A page whose grid changed while its socket was connecting got herdr drawn at the old size.

## 1.0.0 — 2026-10-07

First public release.

### Added

- **Browser mirror of the herdr TUI.** Every browser tab runs a real `herdr` client in a PTY on the server (Bun 1.3.5 or newer) and shows it in xterm.js with the WebGL renderer and a bundled JetBrains Mono Nerd Font. Each tab has its own size and shares the session state; up to six tabs by default (`HERDR_WEB_MAX_CLIENTS`).
- **Phone and tablet support.** Touch drag scrolls the pane under the finger, a long press is a right-click, and a bottom toolbar offers `Esc`, `Tab`, `C-b`, `Enter`, the arrow keys and `A−` / `A+` font size. Optional LAN mode with `HERDR_WEB_HOST=0.0.0.0`; Apple touch icon for *Add to Home Screen*.
- **Images.** Kitty graphics from panes are parsed on the server and drawn on a canvas over the terminal grid. Pixels are hashed and deduplicated, an image that returns to the screen costs a small reference instead of a re-send, each image is PNG-encoded once on a worker thread and fetched by content hash over HTTP (immutable, browser-cached), and every herdr frame's image operations are delivered as one batch so streaming figures do not blink. Needs herdr 0.9.2 or newer.
- **Input bar.** Paste text, screenshots and files, pick files with the attach button, or drag and drop them anywhere. Files are uploaded to the herdr machine (25 MB each, newest 40 kept) and pasted into the focused pane as absolute paths, one per paste, so agents such as omp attach them.
- **Copy-on-select** reaches the clipboard of the device you browse from (OSC 52, with a fallback for plain-HTTP origins); links printed in panes are clickable.
- **Layout-independent keybindings.** Chords and the key after herdr's prefix are sent by physical key position, so shortcuts work with non-Latin keyboard layouts; typed text is untouched.
- **Reconnect without losing the screen.** A tab keeps its herdr client for a grace period (`HERDR_WEB_LINGER_MS`, 15 s by default). A tab that lost only its socket gets the frames it missed; a reloaded tab gets a snapshot of the screen and its images from a headless terminal kept on the server.
- **Flow control.** A page that parses slower than herdr writes skips frames and receives a snapshot instead of falling behind.
- **Authentication.** A random token (mode `600`) travels in the URL once, then in an HttpOnly cookie. The server listens on loopback by default; `HERDR_WEB_AUTH=off` disables authentication for networks you fully control.
- **herdr plugin integration.** Actions `open`, `start`, `stop` and `status`, a startup hook that starts the server with herdr, and `scripts/web-ctl.sh` as the single entry point for plugin actions and for the shell. Configuration through `.env` in the plugin config directory. Requires herdr 0.7.5 or newer on Linux or macOS.
- A workaround for a glyph-atlas bug in `@xterm/addon-webgl` 0.19.0 that drew wrong letters after heavy colourful output.
- Tests for the wire contract, the Kitty parser, the PNG encoder and store, and the image canvas (`bun run test`), with CI on Linux and macOS.
