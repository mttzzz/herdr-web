import { afterEach, beforeEach, expect, jest, test } from 'bun:test'

import { BINARY, CLOSE, TEXT, decodeRecords, encodeRecord } from '../server/http-transport.ts'
// oxlint-disable-next-line import/no-unassigned-import -- a classic page script: importing it defines HerdrHttpSocket
import './http-socket.js'

const originalFetch = globalThis.fetch
const token = 'example-token'
const wsUrl = `wss://herdr.example/ws?v=3&token=${token}`
const sid = 'ab'.repeat(16)
const encoder = new TextEncoder()
const text = (s: string) => encodeRecord(TEXT, encoder.encode(s))
const close = (code: number) => encodeRecord(CLOSE, Uint8Array.of(code & 255, code >> 8))

/* What the fakes read of the options web/http-socket.js passes to fetch. */
interface PageRequest {
  method?: string
  signal: AbortSignal
  headers: Record<string, string>
  body: Uint8Array
}

let socket: HerdrSocket | null

beforeEach(() => {
  socket = null
})
afterEach(() => {
  socket?.close()
  jest.useRealTimers()
  jest.restoreAllMocks()
  globalThis.fetch = originalFetch
})

/* Bun's fetch type also has `preconnect`, which the page never calls; a fake declares only what it reads. */
function replaceFetch(fake: (url: never, options: never) => Promise<Response>) {
  globalThis.fetch = fake as typeof fetch
}

function mockFetch(handler: (url: URL, options: PageRequest) => Response | Promise<Response>, hold = 25) {
  replaceFetch(async (url: URL, options: PageRequest) => {
    expect(url.protocol).toBe('https:')
    expect(url.searchParams.get('token')).toBe(token)
    if (url.pathname === '/h/open') {
      expect(url.searchParams.get('v')).toBe('3')
      expect(options.method).toBe('POST')
      return Response.json({ sid, hold })
    }
    expect(url.searchParams.get('sid')).toBe(sid)
    return handler(url, options)
  })
}

const waitForAbort = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

test('a retried idle poll can wait the full 25 seconds', async () => {
  jest.useFakeTimers()
  const retryStarted = Promise.withResolvers()
  const nextPoll = Promise.withResolvers()
  const after: (string | null)[] = []
  mockFetch((url, { signal }) => {
    if (url.pathname === '/h/close') return new Response(null, { status: 204 })
    after.push(url.searchParams.get('after'))
    if (after.length === 1) throw new TypeError('poll lost')
    if (after.length === 2) {
      retryStarted.resolve()
      return Promise.race([
        waitForAbort(signal),
        new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(new ArrayBuffer(0))), 25_000)),
      ])
    }
    nextPoll.resolve()
    return waitForAbort(signal)
  }, 25_000)
  socket = new HerdrHttpSocket(wsUrl)
  const opened = Promise.withResolvers<object>()
  const closed: number[] = []
  socket.onopen = opened.resolve
  socket.onclose = ({ code }) => closed.push(code)
  await opened.promise
  await new Promise(queueMicrotask)
  jest.advanceTimersByTime(1)
  await retryStarted.promise
  jest.advanceTimersByTime(25_000)
  await nextPoll.promise
  expect(after).toEqual(['0', '0', '0'])
  expect(closed).toEqual([])
  expect(socket.readyState).toBe(1)
})

test('a throwing message handler closes the transport so the page can resync', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  mockFetch((url) => (url.pathname === '/h/close' ? new Response(null, { status: 204 }) : new Response(text('hello'))))
  const done = Promise.withResolvers<number>()
  socket = new HerdrHttpSocket(wsUrl)
  socket.onmessage = () => {
    throw new Error('handler failed')
  }
  socket.onclose = ({ code }) => done.resolve(code)
  expect(await done.promise).toBe(1011)
  expect(socket.readyState).toBe(3)
})

test.each([
  [4000, 'tab id taken over'],
  [1000, 'herdr failed to start'],
  [1013, 'overloaded'],
])('a gone response preserves close code %i and its reason', async (code, reason) => {
  mockFetch((url) =>
    url.pathname === '/h/close'
      ? new Response(null, { status: 204 })
      : new Response(null, {
          status: 410,
          headers: { 'x-herdr-close-code': String(code), 'x-herdr-close-reason': encodeURIComponent(reason) },
        }),
  )
  const done = Promise.withResolvers<HerdrSocketClose>()
  socket = new HerdrHttpSocket(wsUrl)
  socket.onclose = done.resolve
  expect(await done.promise).toMatchObject({ code, reason })
  expect(socket.readyState).toBe(3)
})

test.each([
  [true, 'current', 400, 'current', 'current'],
  [false, 'current', 400, 'current', null],
  [true, 'current', 429, null, null],
  [true, 'current', 400, null, null],
  [true, 'current', 400, 'restarted', null],
])(
  'the fallback probe checks capability, capacity and the server instance (%s, %s, %i, %s)',
  async (httpTransport, instance, status, header, expected) => {
    const checks: (string | URL)[] = []
    replaceFetch(async (url: string | URL) => {
      checks.push(url)
      if (url === '/health') return Response.json({ httpTransport, instance })
      return new Response(null, { status, headers: header ? { 'x-herdr-web-instance': header } : {} })
    })
    expect(await HerdrHttpSocket.probe(wsUrl)).toBe(expected)
    expect(checks.length).toBe(httpTransport ? 2 : 1)
    if (httpTransport) {
      const check = checks[1] as URL
      expect(check.protocol).toBe('https:')
      expect(check.searchParams.get('token')).toBe(token)
    }
  },
)

test('dispatches open, text, binary and close in order and acknowledges the close', async () => {
  let acknowledged = false
  mockFetch((url) => {
    if (url.searchParams.get('after') === '3') {
      acknowledged = true
      return new Response(null, { status: 410 })
    }
    const body = Buffer.concat([text('hello'), encodeRecord(BINARY, Uint8Array.of(0, 7)), close(4000)])
    return new Response(body)
  })
  const events: (string | number | number[])[] = []
  const done = Promise.withResolvers<void>()
  socket = new HerdrHttpSocket(wsUrl)
  socket.onopen = () => events.push('open')
  socket.onmessage = ({ data }) => events.push(typeof data === 'string' ? data : [...new Uint8Array(data)])
  socket.onclose = ({ code }) => {
    events.push(code)
    done.resolve()
  }
  await done.promise
  expect(events).toEqual(['open', 'hello', [0, 7], 4000])
  expect(acknowledged).toBe(true)
  expect(socket.readyState).toBe(3)
})

test('a lost poll response retries the same after and a 410 reports an abnormal close', async () => {
  const after: (string | null)[] = []
  mockFetch((url) => {
    if (url.pathname === '/h/close') return new Response(null, { status: 204 })
    after.push(url.searchParams.get('after'))
    if (after.length === 1) return new Response(text('hello'))
    if (after.length === 2) throw new TypeError('network down')
    return new Response(null, { status: 410 })
  })
  const done = Promise.withResolvers<number>()
  socket = new HerdrHttpSocket(wsUrl)
  socket.onclose = ({ code }) => done.resolve(code)
  expect(await done.promise).toBe(1006)
  expect(after).toEqual(['0', '1', '1'])
})

test('send batches, retries the original body and waits before sending queued messages', async () => {
  const sends: [string | null, number[][]][] = []
  const done = Promise.withResolvers<void>()
  mockFetch((url, { signal, body, headers }) => {
    if (url.pathname === '/h/close') return new Response(null, { status: 204 })
    if (url.pathname === '/h/poll') return waitForAbort(signal)
    expect(headers['content-type']).toBe('application/octet-stream')
    sends.push([url.searchParams.get('from'), [...decodeRecords(body)].map((r) => [...r.payload])])
    if (sends.length === 1) {
      socket!.send('c')
      throw new TypeError('response lost')
    }
    if (sends.length === 3) done.resolve()
    return new Response(null, { status: 204 })
  })
  socket = new HerdrHttpSocket(wsUrl)
  socket.onopen = () => {
    socket!.send('a')
    socket!.send(Uint8Array.of(98))
  }
  await done.promise
  expect(sends).toEqual([
    ['0', [[97], [98]]],
    ['0', [[97], [98]]],
    ['2', [[99]]],
  ])
})

test('close aborts a poll and releases the session without calling onclose', async () => {
  const polling = Promise.withResolvers<AbortSignal>()
  const released = Promise.withResolvers<void>()
  mockFetch((url, { signal, method }) => {
    if (url.pathname === '/h/close') {
      expect(method).toBe('POST')
      released.resolve()
      return new Response(null, { status: 204 })
    }
    polling.resolve(signal)
    return waitForAbort(signal)
  })
  socket = new HerdrHttpSocket(wsUrl)
  const events: HerdrSocketClose[] = []
  socket.onclose = (ev) => events.push(ev)
  const signal = await polling.promise
  socket.close()
  await released.promise
  expect(signal.aborted).toBe(true)
  expect(events).toEqual([])
  expect(socket.readyState).toBe(3)
})
