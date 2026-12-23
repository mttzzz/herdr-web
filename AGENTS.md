# AGENTS.md

Rules for anyone changing this repository, coding agents included. What herdr-web is and how to install, configure and develop it: [README](README.md). Architecture, wire protocol and the reasons behind them: [docs/how-it-works.md](docs/how-it-works.md). Read the sections you are about to touch first.

## Repository

- **The repository is public.** Code, comments, docs and commit messages are in English. Never commit host names, IP addresses, personal paths, tokens or details of a particular installation; write generic examples (`<your-machine>`, `127.0.0.1`).
- **Docs change with the code, in the same commit.** A user-visible change gets an entry under *Unreleased* in [CHANGELOG.md](CHANGELOG.md) (Keep a Changelog); the README tables (actions, configuration) and docs/how-it-works.md (protocol, defaults and limits, source map) follow the code.
- **Journal.** Releases, decisions and incidents: one line each in [docs/journal.md](docs/journal.md).

## Checks

- **`bun run check` before every push**: `fmt:check`, `lint`, `typecheck` and `test` (`bun test server web`). There is no git hook, so nothing else stops a red push; CI runs the same four on Bun 1.5.0, on Linux and macOS. `bun run fmt` formats, `bun run lint:fix` applies the safe fixes.
- They are Bun's own tools (Bun 1.5), and all code is under them, tests and the page included. `tsconfig.json` is the server and every test, `web/tsconfig.json` the page: classic scripts without a build step, typed in JSDoc, with the globals they leave in `web/globals.d.ts` and `web/page.d.ts`.
- `oxlint.base.json` and `oxlint.program.json` are verbatim copies of the rule set in [nuxt-stack](https://github.com/mttzzz/nuxt-stack) (comments in Russian): never edit or format them. What is ours goes into `.oxlintrc.json`: a shared rule may get stricter, never weaker, except in `overrides` for named files with the reason in a comment. A disable comment in the code carries its reason too.
- A forgotten `await` is fixed with `await`, never with `void`: a check nobody waits for is green whatever breaks. `void` is for event handlers that start work whose errors are handled inside.
- The tests replace the herdr client with a stub script, so they need no herdr and never touch a session.
- The scripts call the built-in commands with `--no-script`: `bun lint` alone runs the script of that name, so without the flag a script would call itself.
- A wire-protocol change updates `server/wire.ts`, `server/protocol.test.ts` and the protocol table in docs/how-it-works.md, and keeps older pages working: a tab left open across an update still runs its old bundle ([versions](docs/how-it-works.md#wire-protocol-and-versions)).

## Running the mirror while you work

- A checkout registered with `herdr plugin link` is the running plugin: `web/` is served from disk on every request, so an edit reaches every open tab on its next reload, and `server/` changes go live on the next server restart. Make risky changes in another checkout, or run a second instance next to the plugin's: `HERDR_WEB_STATE_DIR=<dir> HERDR_WEB_PORT=<port> bun run start` (its own token, log and PID file).
- Test against an isolated herdr session (`herdr --session <name>` and `HERDR_WEB_SESSION=<name>`), never the one you work in: the active workspace, focus, scroll position and overlays are session state shared by every client.
- The herdr client the server spawns gets an environment without any `HERDR_*` variable: herdr refuses to start inside a process it launched, and plugin processes carry `HERDR_ENV`.
- The fallback paths in `scripts/web-ctl.sh` and `server/server.ts` must equal what herdr passes as `HERDR_PLUGIN_STATE_DIR` and `HERDR_PLUGIN_CONFIG_DIR` (on Linux `~/.local/state/herdr/plugins/herdr-web` and `~/.config/herdr/plugins/config/herdr-web`); otherwise a hand-started server and the plugin keep separate tokens, logs and PID files.

## Verifying in a browser

- Drive the page through the Chrome DevTools Protocol: `Input.dispatchKeyEvent` makes trusted events (native paste works), `Input.dispatchTouchEvent` with a phone viewport covers touch. Scripts added with `page.evaluateOnNewDocument` pile up across calls: wrap `WebSocket.send` twice and every frame is logged twice.
- Assert on bytes: what the page sends to the PTY (long press `ESC[<2;col;rowM` then `…m`, tap `ESC[<0;…`, drag `ESC[<64;…` / `ESC[<65;…` wheel reports) and what the xterm.js buffer holds.
- Never judge rendering by screenshots from a browser without a GPU: software WebGL (SwiftShader) shows stale frames. A visual check needs hardware WebGL2 (`document.createElement("canvas").getContext("webgl2")` is not `null`) and a recording of the composited frames (`Page.startScreencast`).
- herdr wraps each frame in synchronized output and xterm.js 6 paints nothing until the frame ends, so the buffer runs ahead of the screen: measure latency from the input to the painted frame.
- Headless Chrome cannot put `image/png` on the clipboard (`DataError`); clipboard text needs `Browser.grantPermissions`.

## Keyboard and input

- herdr reads only the first field of a Kitty keyboard report (`CSI … u`) and ignores the base-layout key, and its prefix mode has no timeout (herdr 0.8.0). The page therefore resolves commands by `KeyboardEvent.code`: compare the normalized US key, never `e.key`; chords reach xterm.js with `key` and `keyCode` redefined to the US key (xterm.js encodes Ctrl and Alt from `keyCode`); the key after the prefix goes out through `send()`, because xterm.js defers A–Z keydowns to keypress, which would bring the layout's letter back.
- xterm.js 6 emits mouse reports through `onData` (5.x used `onBinary`); the page listens to both.
- One absolute path per paste: omp attaches a pasted file only when the paste is exactly one absolute path on one line.

## Decisions

- **xterm.js stays.** In August 2026 ghostty-web 0.4.0 (no mouse reporting, the wheel turned into arrow keys, paste without bracketing, 1 px stripes at a fractional device pixel ratio, no focus on canvas click) and wterm 0.3.2 (no mouse reporting, no paste API) were tried and rejected. No web terminal library renders Kitty graphics, which is why the mirror has its own parser and canvas ([Images](docs/how-it-works.md#images)); `@xterm/addon-image` handles SIXEL and iTerm2 images only.
