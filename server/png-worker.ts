/*
 * PNG encoding off the mirror's event loop (see server/image-store.ts): a 1568x882 game
 * screenshot is ~50 ms of filtering and deflate, and on the main thread that is 50 ms in which
 * no terminal byte reaches any tab.
 */

import { encodePng } from "./png.ts";

interface EncodeJob {
  id: number;
  px: ArrayBuffer;
  w: number;
  h: number;
  channels: 3 | 4;
}

/* The worker's global scope, declared the way Bun's documentation does it. */
declare var self: Worker;

self.onmessage = ({ data }: MessageEvent<EncodeJob>) => {
  try {
    const png = encodePng(new Uint8Array(data.px), data.w, data.h, data.channels);
    postMessage({ id: data.id, png }, [png.buffer as ArrayBuffer]);
  } catch (err) {
    postMessage({ id: data.id, error: String(err) });
  }
};
