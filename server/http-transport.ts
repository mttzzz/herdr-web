import type { Conn } from "./server.ts";

export const HTTP_IDLE_MS = 15_000;
export const HTTP_BATCH_BYTES = 1024 * 1024;
export const BACKPRESSURE_BYTES = 32 * 1024 * 1024;

export const BINARY = 0x00;
export const TEXT = 0x01;
export const CLOSE = 0x02;
const HEADER_BYTES = 5;
const CLOSE_TTL_MS = 10_000;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeRecord(kind: number, payload: Uint8Array) {
  const record = new Uint8Array(HEADER_BYTES + payload.length);
  record[0] = kind;
  new DataView(record.buffer).setUint32(1, payload.length, true);
  record.set(payload, HEADER_BYTES);
  return record;
}

export function* decodeRecords(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  while (off < bytes.length) {
    if (bytes.length - off < HEADER_BYTES) throw new Error("truncated record header");
    const kind = bytes[off];
    const len = view.getUint32(off + 1, true);
    off += HEADER_BYTES;
    if (len > bytes.length - off) throw new Error("truncated record payload");
    yield { kind, payload: bytes.subarray(off, off + len) };
    off += len;
  }
}

type Options = {
  data: Conn["data"];
  hold: number;
  idleMs?: number;
  onMessage: (conn: Conn, msg: string | Uint8Array) => void;
  onClose: (conn: Conn, code: number, reason: string) => void;
  onBackpressure?: () => void;
  onDelete: () => void;
};

export interface HttpConn extends Conn {
  poll(after: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | 400 | 410>;
  receive(from: number, bytes: Uint8Array): 204 | 400 | 409 | 410;
}

export function createHttpConn({
  data,
  hold,
  idleMs = HTTP_IDLE_MS,
  onMessage,
  onClose,
  onBackpressure,
  onDelete,
}: Options): HttpConn {
  let readyState = 1;
  let deleted = false;
  let received = 0;
  let acked = 0;
  let offered = 0;
  let out: Uint8Array<ArrayBuffer>[] = [];
  let queuedBytes = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let pending: ((body: Uint8Array<ArrayBuffer>) => void) | undefined;
  let flushQueued = false;

  function waitForPoll() {
    if (readyState !== 1) return;
    clearTimeout(idle);
    // The browser may still be downloading the previous batch. Allow its
    // request timeout and the usual gap before it retries or acknowledges.
    const reading = offered > acked ? hold + 10_000 : 0;
    idle = setTimeout(() => conn.close(1001, "poll idle"), Math.min(idleMs + reading, 2_147_483_647));
  }

  function remove() {
    deleted = true;
    clearTimeout(expiry);
    out = [];
    queuedBytes = 0;
    onDelete();
  }

  function batch() {
    let count = 0;
    let size = 0;
    while (count < out.length) {
      const next = out[count].byteLength;
      if (count && size + next > HTTP_BATCH_BYTES) break;
      size += next;
      count++;
    }
    offered = Math.max(offered, acked + count);
    if (count === 1) return out[0];
    const body = new Uint8Array(size);
    let off = 0;
    for (let i = 0; i < count; i++) {
      body.set(out[i], off);
      off += out[i].byteLength;
    }
    return body;
  }

  function enqueue(record: Uint8Array<ArrayBuffer>) {
    out.push(record);
    queuedBytes += record.byteLength;
    if (!pending || flushQueued) return;
    flushQueued = true;
    queueMicrotask(() => {
      flushQueued = false;
      if (pending && out.length) pending(batch());
    });
  }

  const conn: HttpConn = {
    data,
    get readyState() {
      return readyState;
    },

    send(msg) {
      if (readyState !== 1) return 0;
      const payload = typeof msg === "string" ? encoder.encode(msg) : msg;
      if (queuedBytes + HEADER_BYTES + payload.byteLength > BACKPRESSURE_BYTES) {
        onBackpressure?.();
        return 0;
      }
      // PTY buffers can be reused as soon as send returns.
      const record = encodeRecord(typeof msg === "string" ? TEXT : BINARY, payload);
      enqueue(record);
      return record.byteLength;
    },

    close(code = 1000, reason = "") {
      if (readyState !== 1) return;
      readyState = 3;
      clearTimeout(idle);
      const text = encoder.encode(reason);
      const payload = new Uint8Array(2 + text.length);
      new DataView(payload.buffer).setUint16(0, code, true);
      payload.set(text, 2);
      enqueue(encodeRecord(CLOSE, payload));
      expiry = setTimeout(remove, CLOSE_TTL_MS);
      onClose(conn, code, reason);
    },

    async poll(after, signal) {
      if (deleted) return 410;
      if (!Number.isSafeInteger(after) || after < acked || after > offered) return 400;
      pending?.(EMPTY);
      if (after > acked) {
        for (const record of out.splice(0, after - acked)) queuedBytes -= record.byteLength;
        acked = after;
      }
      if (readyState === 3 && out.length === 0) {
        remove();
        return 410;
      }
      if (out.length || signal?.aborted) {
        const body = signal?.aborted ? EMPTY : batch();
        waitForPoll();
        return body;
      }

      clearTimeout(idle);
      return new Promise((resolve) => {
        const abort = () => finish(EMPTY);
        const timer = setTimeout(abort, hold);
        function finish(body: Uint8Array<ArrayBuffer>) {
          pending = undefined;
          signal?.removeEventListener("abort", abort);
          clearTimeout(timer);
          waitForPoll();
          resolve(body);
        }
        pending = finish;
        signal?.addEventListener("abort", abort, { once: true });
      });
    },

    receive(from, bytes) {
      if (deleted) return 410;
      if (!Number.isSafeInteger(from) || from < 0) return 400;
      if (from > received) return 409;
      let records;
      try {
        // Validate the whole batch before any input reaches the PTY.
        records = [...decodeRecords(bytes)];
        if (records.some(({ kind }) => kind !== BINARY && kind !== TEXT)) return 400;
      } catch {
        return 400;
      }
      for (const { kind, payload } of records) {
        if (from++ < received) continue;
        // A send may race with a server close. Keep the close code on the poll
        // path and discard input to the seat after it has detached.
        if (readyState === 1) onMessage(conn, kind === TEXT ? decoder.decode(payload) : payload);
        received++;
      }
      return 204;
    },
  };
  waitForPoll();
  return conn;
}
