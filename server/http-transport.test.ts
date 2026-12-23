import { describe, expect, jest, test } from 'bun:test'

import {
  BACKPRESSURE_BYTES,
  BINARY,
  CLOSE,
  HTTP_BATCH_BYTES,
  TEXT,
  createHttpConn,
  decodeRecords,
  encodeRecord,
  type HttpConn,
} from './http-transport.ts'
import type { Conn } from './server.ts'

const text = (s: string) => encodeRecord(TEXT, new TextEncoder().encode(s))
/** A poll's batch; a status in its place fails the test. */
const bytesOf = (answer: Uint8Array | 400 | 410) => {
  if (typeof answer === 'number') throw new Error(`poll answered ${answer}`)
  return answer
}
const strings = (answer: Uint8Array | 400 | 410) =>
  [...decodeRecords(bytesOf(answer))].map(({ payload }) => new TextDecoder().decode(payload))
/** The data of a connection whose page has just arrived; the transport only holds it. */
const connData = (): Conn['data'] => ({
  transport: 'http',
  cols: 80,
  rows: 24,
  proto: 3,
  tab: null,
  resume: null,
  flow: { sent: 0, acked: null },
  seat: null,
})
const controller = (options: Partial<Parameters<typeof createHttpConn>[0]> = {}) => {
  const messages: (string | Uint8Array)[] = []
  const closed = Promise.withResolvers<Conn>()
  const deleted = Promise.withResolvers<void>()
  const conn = createHttpConn({
    data: connData(),
    hold: 25,
    onMessage: (_, msg) => messages.push(msg),
    onClose: closed.resolve,
    onDelete: deleted.resolve,
    ...options,
  })
  return { conn, messages, closed: closed.promise, deleted: deleted.promise }
}

async function dispose(conn: HttpConn, after = 0) {
  conn.close()
  let seen = after
  for (;;) {
    const body = await conn.poll(seen)
    if (body === 410) return
    seen += [...decodeRecords(bytesOf(body))].length
  }
}

describe('HTTP transport', () => {
  test('decodes mixed records and rejects truncated headers and payloads', () => {
    const bytes = Buffer.concat([text('终端'), encodeRecord(BINARY, new Uint8Array(0))])
    const records = [...decodeRecords(bytes)]
    expect(records.map(({ kind }) => kind)).toEqual([TEXT, BINARY])
    expect(strings(bytes)).toEqual(['终端', ''])
    expect(() => [...decodeRecords(bytes.subarray(0, -1))]).toThrow('truncated record header')
    expect(() => [...decodeRecords(text('abc').subarray(0, -1))]).toThrow('truncated record payload')
  })

  test('replays unconfirmed records, trims confirmed records and batches synchronous sends', async () => {
    const { conn } = controller()
    try {
      const first = conn.poll(0)
      conn.send('one')
      conn.send('two')
      expect(strings(await first)).toEqual(['one', 'two'])
      expect(strings(await conn.poll(0))).toEqual(['one', 'two'])
      expect(strings(await conn.poll(1))).toEqual(['two'])
      expect(await conn.poll(0)).toBe(400)
      expect(await conn.poll(3)).toBe(400)
      expect(bytesOf(await conn.poll(2)).byteLength).toBe(0)
    } finally {
      await dispose(conn, 2)
    }
  })

  test('replaces a pending poll and handles both abort and hold timeout', async () => {
    const { conn } = controller()
    try {
      const first = conn.poll(0)
      const abort = new AbortController()
      const second = conn.poll(0, abort.signal)
      expect(bytesOf(await first).byteLength).toBe(0)
      abort.abort()
      expect(bytesOf(await second).byteLength).toBe(0)
      expect(bytesOf(await conn.poll(0)).byteLength).toBe(0)
    } finally {
      await dispose(conn)
    }
  })

  test('deduplicates a retried send, rejects gaps and validates the full batch before dispatch', async () => {
    const { conn, messages } = controller()
    try {
      expect(conn.receive(1, text('gap'))).toBe(409)
      expect(conn.receive(0, Buffer.concat([text('bad'), Uint8Array.of(1)]))).toBe(400)
      expect(messages).toEqual([])
      expect(conn.receive(0, text('one'))).toBe(204)
      expect(conn.receive(0, Buffer.concat([text('one'), text('two')]))).toBe(204)
      expect(conn.receive(1, text('two'))).toBe(204)
      expect(messages).toEqual(['one', 'two'])
    } finally {
      await dispose(conn)
    }
  })

  test('caps batches, delivers one large record and counts the unconfirmed backlog', async () => {
    let backpressure = 0
    const { conn } = controller({
      onBackpressure: () => {
        backpressure++
      },
    })
    try {
      expect(conn.send(new Uint8Array(HTTP_BATCH_BYTES))).toBeGreaterThan(HTTP_BATCH_BYTES)
      conn.send('next')
      const first = await conn.poll(0)
      expect([...decodeRecords(bytesOf(first))]).toHaveLength(1)
      expect(strings(await conn.poll(1))).toEqual(['next'])
      expect(conn.send(new Uint8Array(BACKPRESSURE_BYTES - 5))).toBe(0)
      const poll = conn.poll(2)
      expect(conn.send(new Uint8Array(BACKPRESSURE_BYTES - 5))).toBe(BACKPRESSURE_BYTES)
      expect(bytesOf(await poll).byteLength).toBe(BACKPRESSURE_BYTES)
      expect(conn.send('overflow')).toBe(0)
      expect(backpressure).toBe(2)
    } finally {
      await dispose(conn, 2)
    }
  })

  test('close wakes the poll, calls the close hook and retains the record until acknowledged', async () => {
    const { conn, closed, deleted } = controller()
    const poll = conn.poll(0)
    conn.close(4000, 'taken over')
    expect(await closed).toBe(conn)
    expect(conn.readyState).toBe(3)
    const [{ kind, payload }] = [...decodeRecords(bytesOf(await poll))]
    expect(kind).toBe(CLOSE)
    expect(new DataView(payload.buffer, payload.byteOffset).getUint16(0, true)).toBe(4000)
    expect(new TextDecoder().decode(payload.subarray(2))).toBe('taken over')
    expect([...decodeRecords(bytesOf(await conn.poll(0)))]).toHaveLength(1)
    expect(await conn.poll(1)).toBe(410)
    await deleted
    expect(conn.receive(0, text('late'))).toBe(410)
  })

  test('a pending poll prevents idle close, and abort restarts the idle clock', async () => {
    const closed = Promise.withResolvers<Conn>()
    const conn = createHttpConn({
      data: connData(),
      hold: 1000,
      idleMs: 20,
      onMessage() {},
      onClose: closed.resolve,
      onDelete() {},
    })
    const abort = new AbortController()
    const poll = conn.poll(0, abort.signal)
    await Bun.sleep(50)
    expect(conn.readyState).toBe(1)
    abort.abort()
    await poll
    expect(await closed.promise).toBe(conn)
    await dispose(conn)
  })

  test('an offered batch can still be acknowledged after the ordinary idle gap', async () => {
    jest.useFakeTimers()
    const { conn } = controller()
    try {
      const poll = conn.poll(0)
      conn.send('batch still downloading')
      expect(strings(await poll)).toEqual(['batch still downloading'])
      jest.advanceTimersByTime(16_000)
      expect(conn.readyState).toBe(1)
      const ack = conn.poll(1)
      jest.advanceTimersByTime(25)
      expect(bytesOf(await ack).length).toBe(0)
      jest.advanceTimersByTime(15_001)
      expect(conn.readyState).toBe(3)
    } finally {
      await dispose(conn, 1)
      jest.useRealTimers()
    }
  })
})
