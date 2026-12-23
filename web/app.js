/*
 * herdr-web client. Mirrors the WS protocol implemented by server/server.ts:
 *   binary out : raw input bytes
 *   text out   : {"t":"resize","cols":N,"rows":M} | {"t":"metrics",…} | {"t":"miss","id":N}
 *                | {"t":"ack","n":N} (terminal bytes parsed on this socket: flow control)
 *   binary in  : 0x00 | terminal bytes            -> term.write
 *                0x01 | u32le jsonLen | ops json  -> kitty view (pixels: GET op.url)
 *   text in    : {"t":"hello","prefix":"ctrl+b","gen":G,"seq":N,"resumed":B,"missed":M} on
 *                open, {"t":"snapshot","seq":N,"frames":2} before a snapshot of the screen,
 *                {"t":"exit","code":N} at the end
 *
 * Image bytes never pass through xterm.js, nor through the WebSocket: the server cuts the
 * kitty APC out of the stream and the page fetches the pixels by URL.
 */
;(() => {
  'use strict'

  /* ---------- token ---------- */

  const params = new URLSearchParams(location.search)
  const token = params.get('token') || ''
  const mode = params.get('transport')
  if (token || mode === 'auto') {
    /* The cookie covers reloads. Explicit auto resets the remembered choice once. */
    const url = new URL(location.href)
    url.searchParams.delete('token')
    if (mode === 'auto') url.searchParams.delete('transport')
    history.replaceState(null, '', url)
  }

  /**
   * An element of index.html.
   * @template {Element} T
   * @param {string} id
   * @param {new () => T} kind
   * @returns {T}
   */
  function byId(id, kind) {
    const el = document.getElementById(id)
    if (!(el instanceof kind)) throw new Error(`index.html has no #${id} of the expected kind`)
    return el
  }

  /* ---------- terminal ---------- */

  const FONT = '"JetBrainsMono Nerd Web", monospace'
  let fontSize = parseInt(localStorage.getItem('herdr-web-font-size') || '14', 10) || 14

  const term = new Terminal({
    fontFamily: FONT,
    fontSize,
    allowProposedApi: true,
    scrollback: 0 /* herdr scrolls itself; xterm's own scrollback only fights it */,
    theme: { background: '#0d1117' },
  })

  const fit = new FitAddon.FitAddon()
  term.loadAddon(fit)

  const unicode11 = new Unicode11Addon.Unicode11Addon()
  term.loadAddon(unicode11)
  term.unicode.activeVersion = '11'

  /* OSC 52: herdr auto-copies its selections by emitting \x1b]52;c;<b64> to every
   * client. The stock provider uses navigator.clipboard, which only exists in
   * secure contexts (https / localhost) — over plain LAN HTTP fall back to the
   * hidden-textarea + execCommand("copy") trick (still allowed on user gesture,
   * and the copy always lands right after a selection mouseup). */
  const clipboardProvider = {
    /** @param {string} sel */
    async readText(sel) {
      if (sel !== 'c' || !navigator.clipboard?.readText) return ''
      try {
        return await navigator.clipboard.readText()
      } catch {
        return ''
      }
    },
    /**
     * @param {string} sel
     * @param {string} text
     */
    async writeText(sel, text) {
      if (sel !== 'c') return
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text)
          return
        } catch {} /* permission denied -> try the legacy path */
      }
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
      document.body.appendChild(ta)
      const prev = document.activeElement
      ta.focus()
      ta.select()
      try {
        document.execCommand('copy')
      } catch {}
      ta.remove()
      if (prev && 'focus' in prev && typeof prev.focus === 'function') prev.focus()
    },
  }
  term.loadAddon(new ClipboardAddon.ClipboardAddon(undefined, clipboardProvider))

  /* Links in pane output are clickable. Through a browser that is the only way to reach an
   * address printed in the terminal: the server's clipboard belongs to the herdr machine, not
   * to this device, and herdr does not forward a pane's OSC 52. */
  if (window.WebLinksAddon?.WebLinksAddon) {
    term.loadAddon(new WebLinksAddon.WebLinksAddon((event, uri) => window.open(uri, '_blank', 'noopener')))
  }

  const termEl = byId('term', HTMLElement)
  term.open(termEl)

  /* Kitty graphics: the server hands over ready operations, this paints them on one canvas
   * over the cell grid (xterm.js never sees an image byte). */
  const kittyLayerHost = () => termEl.querySelector('.xterm-screen') ?? termEl
  const cellSize = () => {
    /* No public API for the css cell size in xterm 6.0; @xterm/addon-fit reads the same
     * private field (src/FitAddon.ts:41). */
    const d = term._core?._renderService?.dimensions?.css?.cell
    if (d?.width && d?.height) return { w: d.width, h: d.height }
    const screen = kittyLayerHost()
    if (screen && term.cols && term.rows) {
      return { w: screen.clientWidth / term.cols, h: screen.clientHeight / term.rows }
    }
    return { w: 8, h: 16 }
  }
  const kitty = HerdrKittyView.createKittyView({
    mount: kittyLayerHost(),
    getCell: cellSize,
    getGrid: () => ({ cols: term.cols, rows: term.rows }),
    onMiss: (id) => sendJson({ t: 'miss', id }),
  })

  /* Geometry follows the grid: a repaint or a reflow moves every placement. */
  term.onRender(() => kitty.invalidate())
  term.onResize(() => {
    kitty.invalidate()
    sendMetrics()
  })

  window.__term = term /* debug handle (page is token-gated anyway) */
  window.__kittyView = kitty

  /* Right-click belongs to herdr (xterm reports button-3 to the PTY on mousedown);
   * without this the browser's own context menu opens on top of herdr's. */
  termEl.addEventListener('contextmenu', (e) => e.preventDefault())

  /* Touch gestures. herdr is a mouse-tracking alt-screen app: it scrolls on wheel
   * reports and opens its menus on button 3 — xterm.js turns neither touch drags nor
   * long presses into those. Vertical drags become synthetic line-wheel events at the
   * finger (herdr scrolls the pane under the pointer); a press held still becomes a
   * synthetic right click, since touch devices have no second mouse button. Plain
   * taps stay taps: the engine's own compat mouse events keep doing left click and
   * focus (that's what raises the iOS keyboard). */
  {
    const LONG_PRESS_MS = 450 /* under the ~500ms iOS/Android system recognizers */
    const LONG_PRESS_SLOP = 10 /* px of drift still counted as "held still" */

    /** @type {number | null} */
    let touchY = null
    let startX = 0
    let startY = 0
    let wheelAcc = 0
    let scrolled = false
    let pressTimer = 0
    let longPressed = false

    const lineStep = () => Math.max(12, Math.round(fontSize * 1.4)) /* ~cell height px */
    const screenEl = () => termEl.querySelector('.xterm-screen') ?? termEl

    /* xterm only reports button 3 off real mouse events, and it attaches its mouseup
     * listener to the document while handling the mousedown — so the pair has to go
     * out back to back. */
    /**
     * @param {number} x
     * @param {number} y
     */
    function rightClick(x, y) {
      const at = { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true, view: window }
      const target = screenEl()
      target.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 2 }))
      target.dispatchEvent(new MouseEvent('mouseup', { ...at, buttons: 0 }))
    }

    function cancelLongPress() {
      clearTimeout(pressTimer)
      pressTimer = 0
    }

    termEl.addEventListener(
      'touchstart',
      (e) => {
        cancelLongPress()
        if (e.touches.length !== 1) {
          touchY = null
          return
        }
        const t = e.touches[0]
        startX = t.clientX
        startY = t.clientY
        touchY = t.clientY
        wheelAcc = 0
        scrolled = false
        longPressed = false
        pressTimer = setTimeout(() => {
          pressTimer = 0
          longPressed = true
          touchY = null /* the rest of the gesture belongs to the menu, not to scrolling */
          navigator.vibrate?.(12) /* the only feedback that the press registered */
          rightClick(startX, startY)
        }, LONG_PRESS_MS)
      },
      { passive: true },
    )

    termEl.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length !== 1) return
        const t = e.touches[0]
        if (
          pressTimer &&
          (Math.abs(t.clientX - startX) > LONG_PRESS_SLOP || Math.abs(t.clientY - startY) > LONG_PRESS_SLOP)
        ) {
          cancelLongPress() /* it's a scroll, not a press */
        }
        if (touchY === null) {
          if (longPressed) e.preventDefault()
          return
        }
        wheelAcc += touchY - t.clientY /* finger up -> positive deltaY -> scroll down */
        touchY = t.clientY
        const step = lineStep()
        const target = screenEl()
        while (Math.abs(wheelAcc) >= step) {
          const dir = Math.sign(wheelAcc)
          wheelAcc -= dir * step
          scrolled = true
          target.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: dir,
              deltaMode: 1 /* DOM_DELTA_LINE: one report per step, independent of cell px */,
              clientX: t.clientX,
              clientY: t.clientY,
              bubbles: true,
              cancelable: true,
            }),
          )
        }
        e.preventDefault() /* keep the browser from panning / pull-to-refresh */
      },
      { passive: false },
    )

    /** @param {TouchEvent} e */
    function endTouch(e) {
      cancelLongPress()
      /* A scroll gesture must not click-focus a pane, and the long press already sent
       * its click — cancelling the touch is what stops the engine from synthesizing a
       * left click on top of the menu that just opened. */
      if (scrolled || longPressed) e.preventDefault()
      touchY = null
      longPressed = false
    }

    termEl.addEventListener('touchend', endTouch, { passive: false })
    termEl.addEventListener('touchcancel', endTouch, { passive: false })
  }

  try {
    const webgl = new WebglAddon.WebglAddon()
    webgl.onContextLoss(() => {
      /* iPad Safari likes to drop GL contexts; fall back to the canvas renderer. */
      try {
        webgl.dispose()
      } catch {}
    })
    term.loadAddon(webgl)
    window.__webgl = webgl /* debug handle, like __term */
    /* addon-webgl 0.19.0 draws wrong letters after its glyph atlas merges pages a second time:
     * the merged page lands in a texture slot whose recorded version already matches, so it is
     * never uploaded and its glyphs sample the previous merged page — until a reload. Fixed
     * upstream (xterm.js PR 5883) only in the beta line. A merge removes pages; on the next
     * frame a theme change makes the renderer upload every page again: 162-434 wrong cells of
     * 2256 after 8 merges without this, 0 with it. */
    let reupload = 0
    webgl.onRemoveTextureAtlasCanvas(() => {
      if (reupload) return
      reupload = requestAnimationFrame(() => {
        reupload = 0
        term.options.theme = { ...term.options.theme }
      })
    })
  } catch {} /* no WebGL: xterm.js's default renderer stays */

  /* ---------- herdr's prefix key ---------- */

  /**
   * herdr's binding syntax spells some punctuation out; everything else is a key name.
   * @type {Record<string, string | undefined>}
   */
  const NAMED_KEYS = { esc: 'escape', minus: '-', plus: '+', comma: ',', ampersand: '&', backtick: '`' }

  /** @param {string} spec */
  function parseChord(spec) {
    const parts = spec.toLowerCase().split('+')
    const key = (parts.pop() ?? '').trim()
    return {
      ctrl: parts.includes('ctrl'),
      alt: parts.includes('alt'),
      shift: parts.includes('shift'),
      meta: parts.includes('cmd') || parts.includes('super') || parts.includes('meta'),
      key: NAMED_KEYS[key] ?? key,
    }
  }

  /* herdr's default; the server's hello frame carries the configured one. */
  let prefixChord = parseChord('ctrl+b')
  let prefixPending = false

  /* ---------- websocket ---------- */

  const overlay = byId('overlay', HTMLElement)
  const overlayMsg = byId('overlay-msg', HTMLElement)
  const encoder = new TextEncoder()
  /** @type {HerdrSocket | null} */
  let ws = null

  /* Who this tab is, across reloads: sessionStorage belongs to the tab. The server keeps a
   * tab's herdr client for a few seconds after its socket closes and gives it back to the same
   * tab, so a reload or a dropped socket skips a new herdr attach (15–350 ms). A duplicated tab
   * inherits the id; the server then tells one of the two to pick another (close code 4000).
   * crypto.randomUUID is secure-context only, and the mirror is plain http on the LAN. */
  const TAB_KEY = 'herdr-web-tab'
  const CLOSE_TAKEN_OVER = 4000
  function newTabId() {
    const b = crypto.getRandomValues(new Uint8Array(16))
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  }
  let tabId = ''
  try {
    tabId = sessionStorage.getItem(TAB_KEY) || ''
  } catch {} /* storage blocked: the id lives as long as the page */
  /** @param {string} id */
  function setTabId(id) {
    tabId = id
    try {
      sessionStorage.setItem(TAB_KEY, id)
    } catch {}
  }
  if (!/^[0-9a-f]{32}$/.test(tabId)) setTabId(newTabId())

  /* Where this page stands in its seat's stream, from the server's hello: the numbering (`gen`)
   * and the number of the next binary frame. A page that lost only its socket keeps its screen
   * and asks for the frames after it (`?resume=`), so herdr does not repaint; a reload starts
   * from nothing, so this lives in memory only. */
  /** @type {{ gen: string, seq: number } | null} */
  let stream = null

  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    /* v=3 = "tagged frames, pixels by URL". A tab still running an older bundle (left open
     * across a deploy, or a stale PWA cache) sends v=2 or nothing, and the server keeps
     * speaking what that bundle expects instead of corrupting its grid. */
    const q = new URLSearchParams({ cols: String(term.cols), rows: String(term.rows), v: '3', tab: tabId })
    if (stream) q.set('resume', `${stream.gen}.${stream.seq}`)
    if (token) q.set('token', token)
    return `${proto}//${location.host}/ws?${q}`
  }

  /** @param {Uint8Array<ArrayBuffer>} bytes */
  function send(bytes) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(bytes)
  }

  /** @param {object} obj */
  function sendJson(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj))
  }

  function sendMetrics() {
    const cell = cellSize()
    sendJson({
      t: 'metrics',
      cellW: Math.round(cell.w) || 8,
      cellH: Math.round(cell.h) || 16,
      cols: term.cols,
      rows: term.rows,
      dpr: window.devicePixelRatio || 1,
    })
  }

  const TAG_TERM = 0x00
  const TAG_OPS = 0x01

  /* Flow control: the server holds herdr back while this page has more than a few hundred KB
   * not parsed yet (server/server.ts, FLOW_HIGH), so it is told what the terminal has parsed,
   * per socket. `sock` keeps the previous socket's late callbacks out of the new count. */
  let sock = 0
  let parsed = 0
  let ackPending = false
  /**
   * @param {number} s
   * @param {number} n
   */
  function parsedBytes(s, n) {
    if (s !== sock) return
    parsed += n
    if (ackPending) return
    ackPending = true
    setTimeout(() => {
      ackPending = false
      sendJson({ t: 'ack', n: parsed })
    }, 0)
  }

  /* How this page reaches the server: WebSocket, or HTTP long polling where a network blocks it
   * (web/http-socket.js). */
  const TRANSPORT_KEY = 'herdr-web-transport'
  const HTTP_REMEMBER_MS = 24 * 60 * 60 * 1000
  const WS_OPEN_TIMEOUTS = [5000, 10_000, 20_000]
  const autoTransport = mode !== 'http' && mode !== 'ws'
  /** @type {'ws' | 'http'} */
  let transport = mode === 'http' ? 'http' : 'ws'
  let wsTimeoutStep = 0
  /** @type {{ instance: string, count: number, timedOut: boolean } | null} */
  let failedUpgrade = null
  /** @type {AbortController | null} */
  let fallbackProbe = null
  let rememberFallback = false
  try {
    if (mode === 'auto') localStorage.removeItem(TRANSPORT_KEY)
    if (autoTransport) {
      const lastFallback = JSON.parse(localStorage.getItem(TRANSPORT_KEY) ?? 'null')?.connectedAt
      const age = Date.now() - lastFallback
      if (Number.isFinite(lastFallback) && age >= 0 && age < HTTP_REMEMBER_MS) transport = 'http'
    }
  } catch {}
  window.__transport = transport

  /** @param {ArrayBuffer} buffer */
  function handleFrame(buffer) {
    const tag = new Uint8Array(buffer, 0, 1)[0]
    if (tag === TAG_TERM) {
      const bytes = new Uint8Array(buffer, 1)
      const s = sock
      try {
        term.write(bytes, () => parsedBytes(s, bytes.length))
      } catch (err) {
        /* xterm throws once its write buffer passes 50 MB of unparsed input, and after
         * that the terminal is dead until reload — resync instead. */
        console.error(`[${transport}] terminal write failed, resyncing:`, err)
        resync()
      }
      return
    }
    if (tag !== TAG_OPS) return
    const jsonLen = new DataView(buffer).getUint32(1, true)
    let ops
    try {
      ops = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 5, jsonLen))).ops
    } catch (err) {
      console.error(`[${transport}] bad image frame:`, err)
      return
    }
    kitty.applyOps(ops)
  }

  /* Backoff so a server restart does not turn into a reload-by-hand ritual, and a phone
   * waking up from sleep finds the pane on its own. The first retry goes at once: a dropped
   * socket (Wi-Fi blip, a mirror restart) is back in milliseconds instead of half a second.
   * Only a retry that has to wait shows the overlay, and the backoff resets only once herdr
   * has sent a frame, so a server that accepts and drops the socket cannot spin this loop. */
  const RECONNECT_STEPS = [0, 500, 1000, 2000, 4000, 8000]
  let reconnectAt = 0
  let reconnectTimer = 0
  let closing = false
  let httpPageHidden = false

  /**
   * @param {string} url
   * @param {boolean} timedOut
   */
  async function checkUpgrade(url, timedOut) {
    const probe = new AbortController()
    fallbackProbe = probe
    const timer = setTimeout(() => probe.abort(), 5000)
    overlayMsg.textContent = 'checking connection — tap to retry now'
    overlay.classList.add('show')
    try {
      const instance = await HerdrHttpSocket.probe(url, probe.signal)
      if (fallbackProbe !== probe) return
      const previous = failedUpgrade?.instance === instance ? failedUpgrade : null
      failedUpgrade = instance
        ? {
            instance,
            count: (previous?.count ?? 0) + 1,
            timedOut: timedOut || previous?.timedOut === true,
          }
        : null
      // Allow a slow handshake the longest timeout before trying HTTP.
      if (failedUpgrade && failedUpgrade.count >= (failedUpgrade.timedOut ? WS_OPEN_TIMEOUTS.length : 2)) {
        transport = window.__transport = 'http'
        rememberFallback = true
        console.info('[ws] switching to HTTP long polling after consecutive WebSocket failures')
      }
    } finally {
      clearTimeout(timer)
      if (fallbackProbe === probe) {
        fallbackProbe = null
        scheduleReconnect()
      }
    }
  }

  function scheduleReconnect(notice = '') {
    if (reconnectTimer) return
    if (notice && reconnectAt === 0) reconnectAt = 1
    const delay = RECONNECT_STEPS[Math.min(reconnectAt, RECONNECT_STEPS.length - 1)]
    reconnectAt++
    if (delay > 0) {
      const retry = `reconnecting in ${delay / 1000}s — tap to retry now`
      overlayMsg.textContent = notice ? `${notice} — ${retry}` : retry
      overlay.classList.add('show')
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0
      connect()
    }, delay)
  }

  function resync() {
    closing = true
    try {
      ws?.close()
    } catch {}
    ws = null
    stream = null /* what broke is the terminal: a full repaint, not the frames it missed */
    kitty.clear()
    closing = false
    scheduleReconnect()
  }

  function connect() {
    if (httpPageHidden || ws) return
    clearTimeout(reconnectTimer)
    reconnectTimer = 0
    overlay.classList.remove('show')
    fit.fit()
    prefixPending = false /* a freshly spawned herdr client starts outside prefix mode */
    const useWs = transport === 'ws'
    const url = wsUrl()
    /** @type {HerdrSocket} */
    const conn = useWs ? new WebSocket(url) : new HerdrHttpSocket(url)
    ws = conn
    conn.binaryType = 'arraybuffer'
    let opened = false
    let timedOut = false
    let exitNotice = ''
    const openTimer =
      useWs && autoTransport
        ? setTimeout(() => {
            if (ws !== conn || opened) return
            timedOut = true
            wsTimeoutStep = Math.min(wsTimeoutStep + 1, WS_OPEN_TIMEOUTS.length - 1)
            conn.close()
          }, WS_OPEN_TIMEOUTS[wsTimeoutStep])
        : undefined
    sock++
    parsed = 0

    conn.onopen = () => {
      if (ws !== conn) return
      clearTimeout(openTimer)
      opened = true
      if (useWs) {
        wsTimeoutStep = 0
        failedUpgrade = null
      }
      sendMetrics()
      sendJson({ t: 'ack', n: 0 }) /* this page tells what it parsed: flow control on */
    }

    conn.onmessage = (ev) => {
      if (ws !== conn) return
      if (typeof ev.data === 'string') {
        try {
          const ctl = JSON.parse(ev.data)
          if (ctl && ctl.t === 'exit') {
            exitNotice = ctl.code === -1 ? 'herdr failed to start — check server log' : 'detached'
          }
          if (ctl && ctl.t === 'hello') {
            if (!useWs && rememberFallback) {
              rememberFallback = false
              try {
                localStorage.setItem(TRANSPORT_KEY, JSON.stringify({ connectedAt: Date.now() }))
              } catch {}
            }
            if (typeof ctl.prefix === 'string') prefixChord = parseChord(ctl.prefix)
            /* Not resumed: the whole screen follows, so the overlay state goes, or a stale image
             * would hang over the new grid. A server older than resume says nothing. */
            if (ctl.resumed !== true) kitty.clear()
            /* a resumed stream may have missed nothing, so no frame says herdr is up: this does */
            else reconnectAt = 0
            stream = typeof ctl.gen === 'string' && Number.isInteger(ctl.seq) ? { gen: ctl.gen, seq: ctl.seq } : null
          }
          if (ctl && ctl.t === 'snapshot' && stream && Number.isInteger(ctl.seq)) {
            /* the next `frames` binary frames show the screen as of frame `seq`: after them the
             * count goes on from there, whatever this page skipped */
            stream.seq = ctl.seq - (ctl.frames | 0)
          }
        } catch {}
        return
      }
      reconnectAt = 0 /* herdr is up: the next drop gets an immediate retry again */
      if (stream) stream.seq++
      handleFrame(ev.data)
    }

    conn.onclose = (ev) => {
      clearTimeout(openTimer)
      if (ws !== conn || closing) return
      ws = null
      if (ev.code === CLOSE_TAKEN_OVER) {
        setTabId(newTabId())
        stream = null
      }
      if (!useWs && ev.code === 1011) stream = null /* a failed message handler needs a fresh screen */
      if (useWs && autoTransport && !opened) {
        void checkUpgrade(url, timedOut)
        return
      }
      if (!useWs && autoTransport && (rememberFallback || ev.status === 404)) {
        transport = window.__transport = 'ws'
        wsTimeoutStep = 0
        failedUpgrade = null
        rememberFallback = false
        try {
          localStorage.removeItem(TRANSPORT_KEY)
        } catch {}
      }
      if (ev.reason === 'herdr failed to start') exitNotice = 'herdr failed to start — check server log'
      else if (ev.reason === 'detached') exitNotice = 'detached'
      scheduleReconnect(exitNotice)
    }
  }

  window.addEventListener('pagehide', () => {
    if (transport !== 'http') return
    httpPageHidden = true
    clearTimeout(reconnectTimer)
    reconnectTimer = 0
    ws?.close()
    ws = null
  })

  window.addEventListener('pageshow', () => {
    if (!httpPageHidden) return
    httpPageHidden = false
    connect()
  })

  overlay.addEventListener('click', () => {
    if (fallbackProbe) {
      fallbackProbe.abort()
      fallbackProbe = null
    }
    reconnectAt = 0
    clearTimeout(reconnectTimer)
    reconnectTimer = 0
    overlayMsg.textContent = 'disconnected — tap to reconnect'
    if (!ws) connect()
    term.focus()
  })

  /* ---------- input ---------- */

  term.onData((s) => send(encoder.encode(s)))

  term.onBinary((s) => {
    const b = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff
    send(b)
  })

  /* ---------- keyboard: commands travel by physical key ----------
   * herdr resolves its keybindings from the character the layout produced, so with a
   * Cyrillic (or any non-Latin) layout on, "prefix s" arrives as "prefix ы" and nothing
   * fires. Its own escape hatch (experimental.switch_ascii_input_source_in_prefix)
   * switches the *host* OS input source, which a browser client doesn't have; herdr does
   * ask the outer terminal for kitty alternate keys (CSI > 7 u), but it ignores the
   * base-layout field in the reply (measured on 0.8.0). So the mirror resolves the
   * position itself: KeyboardEvent.code says which character the key carries in the US
   * layout, and that is what herdr gets for commands. Typed text is never touched.
   */

  /** @type {Record<string, string[] | undefined>} */
  const US_BY_CODE = {
    Digit1: ['1', '!'],
    Digit2: ['2', '@'],
    Digit3: ['3', '#'],
    Digit4: ['4', '$'],
    Digit5: ['5', '%'],
    Digit6: ['6', '^'],
    Digit7: ['7', '&'],
    Digit8: ['8', '*'],
    Digit9: ['9', '('],
    Digit0: ['0', ')'],
    Minus: ['-', '_'],
    Equal: ['=', '+'],
    BracketLeft: ['[', '{'],
    BracketRight: [']', '}'],
    Backslash: ['\\', '|'],
    Semicolon: [';', ':'],
    Quote: ["'", '"'],
    Backquote: ['`', '~'],
    Comma: [',', '<'],
    Period: ['.', '>'],
    Slash: ['/', '?'],
  }
  for (let c = 65; c <= 90; c++) {
    US_BY_CODE['Key' + String.fromCharCode(c)] = [String.fromCharCode(c + 32), String.fromCharCode(c)]
  }

  /* Keys that can't be a command by themselves, so they don't consume prefix mode. */
  /** @type {Record<string, 1 | undefined>} */
  const MODIFIER_KEYS = { Shift: 1, Control: 1, Alt: 1, Meta: 1, CapsLock: 1, AltGraph: 1, NumLock: 1, Dead: 1 }

  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || e.isComposing) return true

    /* The character this physical key carries in the US layout. Soft keyboards and some
     * remote-desktop paths leave `code` empty; keyCode stays positional for letters. */
    const pair = US_BY_CODE[e.code]
    let us = pair ? (e.shiftKey ? pair[1] : pair[0]) : ''
    if (!us && e.keyCode >= 65 && e.keyCode <= 90) {
      us = String.fromCharCode(e.shiftKey ? e.keyCode : e.keyCode + 32)
    }

    /* Ctrl/Cmd+V must reach the browser as a native paste event (that's how the client
     * device's clipboard — iPad, phone, Mac — travels); everything else stays with xterm.
     * herdr keeps prefix mode in this case: it never sees the chord. */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && us === 'v') return false

    const hadPrefix = prefixPending
    if (!MODIFIER_KEYS[e.key]) {
      /* Prefix mode has no timeout — it ends with the next real key, and a second prefix
       * chord sends the literal chord to the pane instead of re-entering it. */
      prefixPending =
        !hadPrefix &&
        e.ctrlKey === prefixChord.ctrl &&
        e.altKey === prefixChord.alt &&
        e.metaKey === prefixChord.meta &&
        e.shiftKey === prefixChord.shift &&
        (us || e.key).toLowerCase() === prefixChord.key
    }

    if (!us || us === e.key) return true /* Latin layout, or a key with no character */

    if (e.ctrlKey || e.altKey || e.metaKey) {
      /* Chords are commands, never text: hand xterm the US-layout key and let its own
       * encoder turn it into the control byte / ESC-prefixed sequence. */
      Object.defineProperty(e, 'key', { value: us, configurable: true })
      const upper = us.toUpperCase().charCodeAt(0)
      if (upper >= 65 && upper <= 90) {
        Object.defineProperty(e, 'keyCode', { value: upper, configurable: true })
      }
      return true
    }

    if (hadPrefix) {
      /* A prefix command. Sent from here rather than through xterm because xterm defers
       * A-Z keydowns to the keypress event (a macOS caps-lock workaround) and that event
       * still carries the original character. */
      send(encoder.encode(us))
      e.preventDefault()
      return false
    }

    return true /* plain typing: the user's own layout, byte for byte */
  })

  /* ---------- input bar (paste bridge) ----------
   * A real textarea outside the terminal: paste of text/images/files always works
   * natively there. Files are POSTed to /paste (bytes land on the herdr machine)
   * and come back as absolute paths inserted into the box; Enter pushes the whole
   * box into the focused pane via bracketed paste — omp auto-attaches image paths.
   * Pasting images straight into the terminal is also caught (document capture).
   */

  const ibox = byId('ibox', HTMLTextAreaElement)
  const fileInput = byId('file-input', HTMLInputElement)
  /* the path bar of the file browser (below): it takes a paste itself, like the input box */
  const dlPath = byId('dl-path', HTMLInputElement)

  /** @param {string} name */
  function pasteQuery(name) {
    const q = new URLSearchParams()
    if (token) q.set('token', token)
    if (name) q.set('name', name)
    const s = q.toString()
    return s ? `/paste?${s}` : '/paste'
  }

  function iboxAutosize() {
    ibox.style.height = 'auto'
    ibox.style.height = Math.min(ibox.scrollHeight, 120) + 'px'
  }

  /** @param {string} text */
  function insertIntoIbox(text) {
    const start = ibox.selectionStart ?? ibox.value.length
    const end = ibox.selectionEnd ?? ibox.value.length
    const before = ibox.value.slice(0, start)
    const after = ibox.value.slice(end)
    const sep = before && !/\s$/.test(before) ? ' ' : ''
    ibox.value = before + sep + text + after
    const pos = (before + sep + text).length
    ibox.setSelectionRange(pos, pos)
    iboxAutosize()
  }

  /**
   * Upload files, return their host-side absolute paths (order preserved).
   * @param {(File | null)[]} files
   */
  async function uploadFiles(files) {
    /** @type {string[]} */
    const paths = []
    for (const f of files) {
      if (!f) continue
      try {
        const res = await fetch(pasteQuery(f.name), {
          method: 'POST',
          headers: { 'content-type': f.type || 'application/octet-stream' },
          body: f,
        })
        if (!res.ok) throw new Error(String(res.status))
        paths.push((await res.json()).path)
      } catch (err) {
        console.error('upload failed:', err)
        insertIntoIbox(`<upload failed: ${f.name}>`)
      }
    }
    return paths
  }

  /**
   * Files never sit in the box: they attach to the composer the moment the upload
   * finishes, so you can keep typing the message right in the terminal.
   * @param {(File | null)[]} files
   */
  async function attachFiles(files) {
    const paths = await uploadFiles(files)
    if (paths.length) {
      pastePathsIntoPane(paths)
      term.focus()
    }
  }

  /**
   * omp attaches a pasted path only when the paste is EXACTLY one absolute path on
   * one line (leading '@' or extra words turn it into plain text) — so files are
   * always forwarded as individual bracketed pastes.
   * @param {string[]} paths
   */
  function pastePathsIntoPane(paths) {
    for (const p of paths) term.paste(p)
  }

  function sendIbox() {
    const v = ibox.value.trim()
    if (v) {
      const tokens = v.split(/\s+/)
      if (tokens.every((t) => t.startsWith('/'))) {
        /* only file paths in the box: paste one by one so omp attaches each */
        pastePathsIntoPane(tokens)
      } else {
        term.paste(v)
      }
    }
    ibox.value = ''
    iboxAutosize()
    term.focus()
  }

  ibox.addEventListener('input', iboxAutosize)
  ibox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendIbox()
    } else if (e.key === 'Escape') {
      term.focus()
    }
  })
  ibox.addEventListener('paste', (e) => {
    /* files -> upload; plain text -> native textarea paste, untouched */
    const files = e.clipboardData ? [...e.clipboardData.files] : []
    if (!files.length) return
    e.preventDefault()
    void attachFiles(files)
  })

  byId('send-btn', HTMLElement).addEventListener('pointerdown', (e) => {
    e.preventDefault()
    sendIbox()
  })
  byId('file-btn', HTMLElement).addEventListener('pointerdown', (e) => {
    e.preventDefault()
    fileInput.click()
  })
  fileInput.addEventListener('change', () => {
    void attachFiles([...(fileInput.files ?? [])])
    fileInput.value = ''
  })

  /* Drag & drop anywhere on the page */
  document.addEventListener('dragover', (e) => e.preventDefault())
  document.addEventListener('drop', (e) => {
    e.preventDefault()
    const files = e.dataTransfer ? [...e.dataTransfer.files] : []
    if (files.length) void attachFiles(files)
  })

  /* Pasting an image while focus is in the terminal itself still works. */
  document.addEventListener(
    'paste',
    (e) => {
      if (e.target === ibox || e.target === dlPath) return /* boxes paste natively */
      const items = e.clipboardData ? [...e.clipboardData.items] : []
      const images = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      if (!images.length) return /* plain text: xterm's own paste path */
      e.preventDefault()
      e.stopImmediatePropagation()
      void attachFiles(images.map((it) => it.getAsFile()))
    },
    true,
  )

  /* ---------- file download (browse the herdr machine, save locally) ----------
   * GET /files/list returns one folder level; GET /download sends a file as an attachment.
   * The browser opens at the focused pane's working directory; the path bar takes any absolute
   * path (a file's path opens its folder with the file selected). Nothing here touches the
   * terminal connection.
   */

  /** @typedef {import('../server/wire.ts').Listing} Listing */
  /** @typedef {import('../server/wire.ts').Entry} Entry */

  const dl = byId('dl', HTMLElement)
  const dlBox = byId('dl-box', HTMLElement)
  const dlBtn = byId('dl-btn', HTMLElement)
  const dlList = byId('dl-list', HTMLElement)
  const dlMsg = byId('dl-msg', HTMLElement)
  const dlUp = byId('dl-up', HTMLButtonElement)
  const DL_BATCH = 300
  const DL_ICON = { dir: '\uf07b', file: '\uf15b', other: '\uf128', denied: '\uf05e' }
  /** @type {Listing | null} */
  let dlCurrent = null
  /** @type {AbortController | null} */
  let dlRequest = null
  /** @type {WeakMap<Element, () => void>} */
  const dlMore = new WeakMap()
  const dlObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) dlMore.get(entry.target)?.()
      }
    },
    { root: dlList, rootMargin: '200px' },
  )

  /**
   * Downloads ride the cookie only: a token in the link would sit in the browser's download
   * history. The HEAD check before each download goes the same way, so it fails first.
   * @param {string} endpoint
   * @param {string | null} path
   */
  function filesUrl(endpoint, path, select = false) {
    const q = new URLSearchParams()
    if (path !== null) q.set('path', path)
    if (select) q.set('select', '1')
    if (token && endpoint === '/files/list') q.set('token', token)
    const s = q.toString()
    return s ? `${endpoint}?${s}` : endpoint
  }

  /** @param {Response} res */
  function errorOf(res) {
    const message = res.headers.get('x-herdr-web-error')
    return message === 'forbidden'
      ? 'Not authorized. Reopen the page with your token link.'
      : message || `HTTP ${res.status}`
  }

  /** @param {unknown} err */
  function messageOf(err) {
    return err instanceof Error ? err.message : String(err)
  }

  /**
   * @param {string | null} path
   * @param {boolean} select
   * @param {AbortSignal} signal
   * @returns {Promise<Listing>}
   */
  async function fetchListing(path, select, signal) {
    const res = await fetch(filesUrl('/files/list', path, select), { cache: 'no-store', signal })
    if (!res.ok) throw new Error(errorOf(res))
    return res.json()
  }

  /** @param {number} n */
  function fmtSize(n) {
    if (n < 1024) return `${n} B`
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
    return `${(n / 1024 ** 3).toFixed(2)} GB`
  }
  /** @param {number} x */
  function pad2(x) {
    return String(x).padStart(2, '0')
  }
  /** @param {number} ms */
  function fmtTime(ms) {
    const d = new Date(ms)
    const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    return `${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  /**
   * @param {string} dir
   * @param {string} name
   */
  function joinPath(dir, name) {
    return (dir === '/' ? '' : dir) + '/' + name
  }

  /** @param {string} text */
  function setDlMsg(text, isError = false) {
    dlMsg.textContent = text
    dlMsg.classList.toggle('err', isError)
  }

  /**
   * @param {string} dir
   * @param {Entry} entry
   */
  function rowFor(dir, entry) {
    const actionable = entry.type === 'dir' || entry.type === 'file'
    const row = document.createElement(actionable ? 'button' : 'div')
    row.className = `dl-row ${entry.type}`
    row.dataset.path = joinPath(dir, entry.name)
    row.dataset.type = entry.type
    const icon = document.createElement('span')
    icon.className = 'dl-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = DL_ICON[entry.type]
    const name = document.createElement('span')
    name.className = 'dl-name'
    name.textContent = entry.name
    name.title = entry.type === 'denied' ? 'outside the download roots or not readable' : entry.name
    const size = document.createElement('span')
    size.className = 'dl-size'
    size.textContent = entry.type === 'file' ? fmtSize(entry.size) : ''
    const time = document.createElement('span')
    time.className = 'dl-time'
    time.textContent = entry.mtime ? fmtTime(entry.mtime) : ''
    row.append(icon, name, size, time)
    return row
  }

  /**
   * A folder's rows go in a batch at a time: a 10k-entry folder arrives complete, but the
   * DOM only grows as you scroll to its end.
   * @param {string} dir
   * @param {Entry[]} entries
   * @param {string} [select]
   */
  function renderEntries(dir, entries, select) {
    let i = 0
    /** @type {HTMLElement | null} */
    let sentinel = null
    const at = select === undefined ? -1 : entries.findIndex((entry) => entry.name === select)
    function more() {
      const frag = document.createDocumentFragment()
      const end = Math.min(entries.length, i + DL_BATCH)
      let selectedRow
      for (; i < end; i++) {
        const row = rowFor(dir, entries[i])
        if (i === at) selectedRow = row
        frag.append(row)
      }
      if (sentinel) {
        dlObserver.unobserve(sentinel)
        dlMore.delete(sentinel)
        sentinel.remove()
        sentinel = null
      }
      dlList.append(frag)
      if (selectedRow) {
        selectedRow.classList.add('sel')
        selectedRow.scrollIntoView({ block: 'center' })
      }
      if (i <= at) {
        const last = dlList.lastElementChild
        requestAnimationFrame(() => {
          if (last?.isConnected) more()
        })
      } else if (i < entries.length) {
        sentinel = document.createElement('div')
        sentinel.className = 'dl-note dl-more'
        sentinel.textContent = `… ${entries.length - i} more`
        dlList.append(sentinel)
        dlMore.set(sentinel, more)
        dlObserver.observe(sentinel)
      }
    }
    more()
  }

  function clearListing() {
    const marker = dlList.querySelector('.dl-more')
    if (marker) {
      dlObserver.unobserve(marker)
      dlMore.delete(marker)
    }
    dlList.replaceChildren()
  }

  /** @param {string | null} path */
  async function dlLoad(path, select = false) {
    dlRequest?.abort()
    const request = new AbortController()
    dlRequest = request
    setDlMsg('loading…')
    try {
      const listing = await fetchListing(path, select, request.signal)
      if (request.signal.aborted) return
      dlCurrent = listing
      dlPath.value = listing.path
      dlUp.disabled = !listing.parent
      if (dlList.contains(document.activeElement)) dlList.focus()
      clearListing()
      dlList.scrollTop = 0
      renderEntries(listing.path, listing.entries, listing.select)
      setDlMsg(listing.entries.length ? '' : 'empty folder')
    } catch (err) {
      if (request.signal.aborted) return
      if (select && dlPath.value === path) dlPath.value = dlCurrent?.path ?? ''
      setDlMsg(messageOf(err), true)
    }
  }

  /** @param {string} path */
  async function downloadFile(path) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    /* Checked first: a refused download would otherwise navigate to a bare error page. */
    try {
      const res = await fetch(filesUrl('/download', path), { method: 'HEAD', cache: 'no-store' })
      if (!res.ok) throw new Error(errorOf(res))
    } catch (err) {
      setDlMsg(`${name}: ${messageOf(err)}`, true)
      return
    }
    const a = document.createElement('a')
    a.href = filesUrl('/download', path)
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
    setDlMsg(`downloading ${name}`)
  }

  function openDl() {
    dl.hidden = false
    dlBox.focus()
    void dlLoad(null) /* the focused pane's working directory */
  }
  function closeDl() {
    dlRequest?.abort()
    clearListing()
    dlCurrent = null
    dlPath.value = ''
    dlUp.disabled = true
    dl.hidden = true
    term.focus()
  }

  dlList.addEventListener('click', (e) => {
    const row = e.target instanceof Element ? e.target.closest('.dl-row') : null
    if (!(row instanceof HTMLElement)) return
    const { type, path } = row.dataset
    if (path === undefined) return
    if (type === 'dir') {
      void dlLoad(path)
    } else if (type === 'file') {
      dlList.querySelector('.dl-row.sel')?.classList.remove('sel')
      row.classList.add('sel')
      void downloadFile(path)
    }
  })
  dlBtn.addEventListener('click', openDl)
  byId('dl-close', HTMLElement).addEventListener('click', closeDl)
  byId('dl-refresh', HTMLElement).addEventListener('click', () => {
    void dlLoad(dlCurrent?.path ?? null)
  })
  dlUp.addEventListener('click', () => {
    if (dlCurrent?.parent) void dlLoad(dlCurrent.parent)
  })
  dl.addEventListener('click', (e) => {
    if (e.target === dl) closeDl() /* the backdrop */
  })
  dl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      closeDl()
    }
  })
  dlPath.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return
    e.preventDefault()
    void dlLoad(dlPath.value, true)
  })

  /* The button shows only when the server has downloads on (HERDR_WEB_DOWNLOAD_ROOTS). */
  async function showDlButton() {
    try {
      const res = await fetch(filesUrl('/files/list', null), { method: 'HEAD', cache: 'no-store' })
      if (res.ok) dlBtn.hidden = false
    } catch {} /* no server: the connection's own overlay says so */
  }
  void showDlButton()

  /* ---------- resize ---------- */

  let resizeTimer = 0
  function scheduleFit() {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      const { cols, rows } = term
      fit.fit()
      /* term.onResize already repaints the overlay and re-reports metrics; a fit that
       * changed nothing still needs the cell size resent after a font-size change. */
      if (term.cols !== cols || term.rows !== rows) {
        sendJson({ t: 'resize', cols: term.cols, rows: term.rows })
      } else {
        kitty.invalidate()
        sendMetrics()
      }
    }, 150)
  }

  new ResizeObserver(scheduleFit).observe(termEl)
  /* iOS keyboard show/hide resizes the visual viewport, not the layout one. */
  window.visualViewport?.addEventListener('resize', scheduleFit)

  /* ---------- toolbar ---------- */

  /** @type {Record<string, string | undefined>} */
  const ESC_SEQS = {
    '\\x1b': '\x1b',
    '\\t': '\t',
    '\\x02': '\x02',
    '\\r': '\r',
    '\\x1b[A': '\x1b[A',
    '\\x1b[B': '\x1b[B',
    '\\x1b[C': '\x1b[C',
    '\\x1b[D': '\x1b[D',
  }

  for (const btn of document.querySelectorAll('#bar button[data-seq]')) {
    if (!(btn instanceof HTMLElement)) continue
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault() /* keep focus (and the iOS keyboard) on the terminal */
      send(encoder.encode(ESC_SEQS[btn.dataset.seq ?? ''] ?? ''))
      /* The C-b button opens prefix mode exactly like the chord does, so the command key
       * that follows has to be latinized too. */
      if ('prefix' in btn.dataset) prefixPending = !prefixPending
    })
  }

  /** @param {number} delta */
  function bumpFont(delta) {
    fontSize = Math.min(24, Math.max(8, fontSize + delta))
    localStorage.setItem('herdr-web-font-size', String(fontSize))
    term.options.fontSize = fontSize
    scheduleFit()
  }
  byId('font-dec', HTMLElement).addEventListener('pointerdown', (e) => {
    e.preventDefault()
    bumpFont(-1)
  })
  byId('font-inc', HTMLElement).addEventListener('pointerdown', (e) => {
    e.preventDefault()
    bumpFont(1)
  })

  /* ---------- boot ---------- */

  /* Fit with the real font metrics: connect only after the woff2 faces are usable,
   * otherwise the first fit() measures a fallback font and the grid is wrong. */
  const faces = [`400 ${fontSize}px "JetBrainsMono Nerd Web"`, `700 ${fontSize}px "JetBrainsMono Nerd Web"`]
  void Promise.race([
    Promise.all(faces.map((f) => document.fonts.load(f))),
    new Promise((r) => setTimeout(r, 3000)),
  ]).finally(() => {
    fit.fit()
    connect()
    if (dl.hidden) term.focus()
  })
})()
