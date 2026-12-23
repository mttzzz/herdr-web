/* WebSocket-shaped transport for v3 pages on networks that block Upgrade. */
;(() => {
  'use strict'

  const BINARY = 0x00
  const TEXT = 0x01
  const CLOSE = 0x02
  const HEADER_BYTES = 5
  const MAX_BATCH_BYTES = 1024 * 1024
  const IDLE_MS = 15_000
  const RETRY_MS = [0, 500, 1000, 2000]
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  /** @implements {HerdrSocket} */
  class HttpSocket {
    readyState = 0
    binaryType = 'arraybuffer'
    /** @type {HerdrSocket['onopen']} */
    onopen = null
    /** @type {HerdrSocket['onmessage']} */
    onmessage = null
    /** @type {HerdrSocket['onclose']} */
    onclose = null

    #url
    #token
    #sid = ''
    #hold = 0
    #after = 0
    #from = 0
    /** @type {Uint8Array<ArrayBuffer>[]} */
    #pending = []
    #sending = false
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    #sendTimer
    #lifetime = new AbortController()

    /**
     * @param {string} wsUrl
     * @param {AbortSignal} [signal]
     */
    static async probe(wsUrl, signal) {
      /** @type {RequestInit} */
      const options = { cache: 'no-store', redirect: 'error', signal }
      try {
        const health = await fetch('/health', options)
        if (!health.ok) return null
        const { httpTransport, instance } = await health.json()
        if (httpTransport !== true || typeof instance !== 'string' || !instance) return null
        const url = new URL(wsUrl)
        url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
        // The ordinary GET runs the same auth and capacity checks as an upgrade.
        const check = await fetch(url, options)
        return check.status === 400 && check.headers.get('x-herdr-web-instance') === instance ? instance : null
      } catch {
        return null
      }
    }

    /** @param {string} wsUrl */
    constructor(wsUrl) {
      const url = new URL(wsUrl)
      url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
      this.#url = url
      this.#token = url.searchParams.get('token')
      void this.#open()
    }

    /** @param {string} path */
    #endpoint(path) {
      const url = new URL('/h/' + path, this.#url)
      if (this.#sid) url.searchParams.set('sid', this.#sid)
      if (this.#token) url.searchParams.set('token', this.#token)
      return url
    }

    async #open() {
      const url = this.#endpoint('open')
      url.search = this.#url.search
      try {
        // Let an in-flight open finish after close(), so we can release its session.
        const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(IDLE_MS) })
        if (!res.ok) {
          this.#fail(1006, res.status)
          return
        }
        const { sid, hold } = await res.json()
        if (typeof sid !== 'string' || !/^[0-9a-f]{32}$/.test(sid) || !Number.isSafeInteger(hold) || hold <= 0) {
          throw new Error('invalid HTTP session')
        }
        this.#sid = sid
        this.#hold = hold
      } catch {
        this.#fail()
        return
      }
      if (this.readyState === 3) {
        this.#release()
        return
      }
      this.readyState = 1
      try {
        this.onopen?.({})
      } catch (err) {
        console.error('[http] open handler failed:', err)
        this.#fail(1011)
        return
      }
      void this.#poll()
    }

    // A timeout covers the whole response, including the poll body. Retries do not
    // change the URL or body, so the server can replay a poll and deduplicate a send.
    /**
     * The body for a 200, true for another expected status, null when the request is given up.
     * @param {URL} url
     * @param {RequestInit} options
     * @param {number} timeout
     * @param {number} status
     */
    async #request(url, options, timeout, status) {
      const lifetime = this.#lifetime.signal
      /** @type {number | undefined} */
      let deadline
      let retry = 0
      while (!lifetime.aborted) {
        const remaining = deadline === undefined ? Infinity : deadline - performance.now()
        if (remaining <= 0) return null
        // The retry window limits when a poll may start. Once accepted, an
        // empty poll can legitimately take the full hold time.
        const attemptMs = status === 200 ? timeout : Math.min(timeout, remaining)
        const attempt = new AbortController()
        const abort = () => attempt.abort()
        const timer = setTimeout(abort, attemptMs)
        lifetime.addEventListener('abort', abort, { once: true })
        try {
          const res = await fetch(url, { ...options, signal: attempt.signal })
          if (res.status === status) return status === 200 ? await res.arrayBuffer() : true
          if (res.status === 410) {
            const code = Number(res.headers.get('x-herdr-close-code'))
            let reason = ''
            try {
              reason = decodeURIComponent(res.headers.get('x-herdr-close-reason') ?? '')
            } catch {}
            this.#fail(code >= 1000 && code <= 4999 && Number.isInteger(code) ? code : 1006, undefined, reason)
            return null
          }
          if (res.status !== 408 && res.status < 500) return null
        } catch {
          // The request or its response may have been lost.
        } finally {
          clearTimeout(timer)
          lifetime.removeEventListener('abort', abort)
        }
        if (lifetime.aborted) return null
        deadline ??= performance.now() + IDLE_MS
        const delay = RETRY_MS[Math.min(retry++, RETRY_MS.length - 1)]
        if (performance.now() + delay >= deadline) return null
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      return null
    }

    async #poll() {
      while (this.readyState === 1) {
        const url = this.#endpoint('poll')
        url.searchParams.set('after', String(this.#after))
        const buffer = await this.#request(url, {}, this.#hold + 10_000, 200)
        if (this.readyState !== 1) return
        try {
          if (buffer instanceof ArrayBuffer && this.#dispatch(buffer)) continue
        } catch (err) {
          console.error('[http] message handler failed:', err)
          this.#fail(1011)
          return
        }
        this.#fail()
        return
      }
    }

    /** @param {ArrayBuffer} buffer */
    #dispatch(buffer) {
      const view = new DataView(buffer)
      let off = 0
      while (off < buffer.byteLength && this.readyState === 1) {
        if (buffer.byteLength - off < HEADER_BYTES) return false
        const kind = view.getUint8(off)
        const len = view.getUint32(off + 1, true)
        off += HEADER_BYTES
        if (len > buffer.byteLength - off) return false
        this.#after++
        if (kind === CLOSE && len >= 2 && off + len === buffer.byteLength) {
          // Acknowledge the terminal record so the server can reclaim the session now.
          const url = this.#endpoint('poll')
          url.searchParams.set('after', String(this.#after))
          void fetch(url, { keepalive: true }).catch(() => {})
          const code = view.getUint16(off, true)
          const reason = decoder.decode(new Uint8Array(buffer, off + 2, len - 2))
          this.#stop()
          this.onclose?.({ code, reason })
          return true
        }
        if (kind !== BINARY && kind !== TEXT) return false
        const data = kind === TEXT ? decoder.decode(new Uint8Array(buffer, off, len)) : buffer.slice(off, off + len)
        off += len
        this.onmessage?.({ data })
      }
      return true
    }

    /** @param {string | Uint8Array<ArrayBuffer>} msg */
    send(msg) {
      if (this.readyState !== 1) return
      const text = typeof msg === 'string'
      const payload = text ? encoder.encode(msg) : msg
      const size = HEADER_BYTES + payload.byteLength
      if (size > MAX_BATCH_BYTES) {
        this.#fail(1009)
        return
      }
      const record = new Uint8Array(size)
      record[0] = text ? TEXT : BINARY
      new DataView(record.buffer).setUint32(1, payload.byteLength, true)
      record.set(payload, HEADER_BYTES)
      this.#pending.push(record)
      if (!this.#sending && this.#sendTimer === undefined) {
        this.#sendTimer = setTimeout(() => {
          this.#sendTimer = undefined
          void this.#flush()
        }, 0)
      }
    }

    async #flush() {
      this.#sending = true
      while (this.readyState === 1 && this.#pending.length) {
        let size = 0
        let count = 0
        for (const record of this.#pending) {
          if (size + record.byteLength > MAX_BATCH_BYTES) break
          size += record.byteLength
          count++
        }
        const records = this.#pending.splice(0, count)
        const body = new Uint8Array(size)
        let off = 0
        for (const record of records) {
          body.set(record, off)
          off += record.byteLength
        }
        const url = this.#endpoint('send')
        url.searchParams.set('from', String(this.#from))
        const ok = await this.#request(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body,
          },
          IDLE_MS,
          204,
        )
        if (!ok) {
          this.#fail()
          break
        }
        this.#from += count
      }
      this.#sending = false
    }

    #stop() {
      this.readyState = 3
      this.#lifetime.abort()
      clearTimeout(this.#sendTimer)
      this.#pending = []
    }

    #release() {
      if (this.#sid) void fetch(this.#endpoint('close'), { method: 'POST', keepalive: true }).catch(() => {})
    }

    /**
     * @param {number} [code]
     * @param {number} [status]
     * @param {string} [reason]
     */
    #fail(code = 1006, status, reason) {
      if (this.readyState === 3) return
      this.close()
      this.onclose?.({ code, status, reason })
    }

    close() {
      if (this.readyState === 3) return
      this.#stop()
      this.#release()
    }
  }

  globalThis.HerdrHttpSocket = HttpSocket
})()
