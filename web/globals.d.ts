/*
 * What the page's own scripts leave on globalThis: classic <script> tags, no modules and no
 * build step. The tests import these scripts too, and they run on Bun, so nothing here may
 * need the browser's types (those are in page.d.ts).
 */
import type { Op } from "../server/ops.ts";

declare global {
  /** An event handler property that takes the browser's own event as well as our plain object. */
  type HerdrHandler<E> = { bivarianceHack(ev: E): void }["bivarianceHack"] | null;

  interface HerdrSocketMessage {
    data: string | ArrayBuffer;
  }

  interface HerdrSocketClose {
    code: number;
    reason?: string;
    /** the HTTP status that refused the session; HerdrHttpSocket only */
    status?: number;
  }

  /** The part of a WebSocket the page uses: what WebSocket and HerdrHttpSocket share. */
  interface HerdrSocket {
    readonly readyState: number;
    binaryType: string;
    onopen: HerdrHandler<object>;
    onmessage: HerdrHandler<HerdrSocketMessage>;
    onclose: HerdrHandler<HerdrSocketClose>;
    send(msg: string | Uint8Array<ArrayBuffer>): void;
    close(): void;
  }

  /** web/http-socket.js */
  var HerdrHttpSocket: {
    new (wsUrl: string): HerdrSocket;
    /** the server instance that can take this page over HTTP, or null */
    probe(wsUrl: string, signal?: AbortSignal): Promise<string | null>;
  };

  interface HerdrKittyOptions {
    /** the element the canvas goes into */
    mount: { readonly clientWidth: number; readonly clientHeight: number; appendChild(node: object): unknown };
    getCell?: () => { w: number; h: number };
    getGrid?: () => { cols: number; rows: number };
    /** pixels the page does not have: their page key, or an image id */
    onMiss?: (id: number) => void;
  }

  interface HerdrKittyView {
    applyOps(ops: Op[]): void;
    clear(): void;
    invalidate(): void;
    stats(): Record<string, unknown>;
  }

  /** web/kitty-view.js */
  var HerdrKittyView: { createKittyView(opts: HerdrKittyOptions): HerdrKittyView };
}
