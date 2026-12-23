/*
 * Wire contract of the mirror: a page that announces `?v=3` gets tagged frames with the
 * kitty APC parsed out and fetches the pixels by URL; a tab still running an older bundle
 * (left open across a deploy, a stale PWA cache) keeps getting what it was built against —
 * pixels inside the frame for `?v=2`, the raw PTY stream for no version at all.
 *
 * The herdr client is replaced by a script that writes one image and some text, so the test
 * needs no herdr server and never touches the live session.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BINARY, HTTP_BATCH_BYTES, decodeRecords, encodeRecord } from "./http-transport.ts";
import "../web/http-socket.js";

const ROOT = join(import.meta.dir, "..");
/* Far from the mirror's default port (8793) and other common dev ports: a bind collision would
 * make /health answer from another server and attach a real client. */
const PORT = 18000 + Math.floor(Math.random() * 1000);
const dir = mkdtempSync(join(tmpdir(), "herdr-web-proto-"));
const IMG_ID = 4242;
const PIXELS = 4 * 4 * 4; /* 4x4 rgba */

let proc = null;
const fake = join(dir, "fake-herdr.sh");

function startMirror(port, overrides = {}) {
  return Bun.spawn(["bun", join(ROOT, "server/server.ts")], {
    env: {
      ...process.env,
      HERDR_WEB_PORT: String(port),
      HERDR_WEB_HOST: "127.0.0.1",
      HERDR_WEB_AUTH: "off",
      HERDR_WEB_HTTP_TRANSPORT: "on",
      HERDR_WEB_HTTP_HOLD_MS: "50",
      HERDR_WEB_MAX_CLIENTS: "6",
      HERDR_WEB_SESSION: "",
      HERDR_WEB_STATE_DIR: dir,
      HERDR_BIN_PATH: fake,
      HERDR_CONFIG_PATH: join(dir, "missing-config.toml"),
      /* short, so that "too late" fits in a test */
      HERDR_WEB_LINGER_MS: "1500",
      /* a page falls behind after a few KB, not after 64 */
      HERDR_WEB_FLOW_HIGH: "16384",
      HERDR_WEB_FLOW_LOW: "4096",
      ...overrides,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForMirror(port) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("mirror did not start");
    await Bun.sleep(100);
  }
}

beforeAll(async () => {
  const b64 = Buffer.alloc(PIXELS, 0x40).toString("base64");
  writeFileSync(
    fake,
    `#!/bin/sh
trap 'printf "repaint-%s;size-%s;" $$ "$(stty size | tr " " x)"' WINCH
printf 'pid-%s;' $$
printf 'hello-from-pane'
printf '\\033[?1000h\\033[?2004h\\033[>7u'
printf '\\0337'
printf '\\033[5;3H'
printf '\\033_Ga=t,f=32,s=4,v=4,i=${IMG_ID},q=2;${b64}\\033\\\\'
printf '\\033_Ga=p,i=${IMG_ID},p=1,c=6,r=3,z=0,C=1,q=2\\033\\\\'
printf '\\0338'
printf 'tail-text'
while :; do
  sleep 0.1
  if [ -f "${dir}/say-$$" ]; then cat "${dir}/say-$$"; rm -f "${dir}/say-$$"; fi
done
`,
  );
  chmodSync(fake, 0o755);

  proc = startMirror(PORT);
  await waitForMirror(PORT);
});

afterAll(() => {
  try {
    proc?.kill();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
});

/** Collect binary messages until `ready(frames)` is happy or the timeout hits; `whileOpen`
 * runs before the socket closes. */
function collect(query, ready, whileOpen = async () => {}, timeoutMs = 8000) {
  const done = Promise.withResolvers();
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?${query}`);
  ws.binaryType = "arraybuffer";
  const frames = [];
  const timer = setTimeout(() => {
    ws.close();
    done.reject(new Error(`timeout; got ${frames.length} frames`));
  }, timeoutMs);
  ws.onmessage = async (ev) => {
    if (typeof ev.data === "string") return;
    frames.push(new Uint8Array(ev.data));
    if (!ready(frames)) return;
    clearTimeout(timer);
    ws.onmessage = null;
    try {
      await whileOpen();
      done.resolve(frames);
    } catch (err) {
      done.reject(err);
    } finally {
      ws.close();
    }
  };
  ws.onerror = (err) => {
    clearTimeout(timer);
    done.reject(new Error(String(err)));
  };
  return done.promise;
}

const tagged = (fs) => fs.some((f) => f[0] === 0x01) && fs.some((f) => f[0] === 0x00);

function terminalText(frames) {
  return Buffer.concat(frames.filter((f) => f[0] === 0x00).map((f) => Buffer.from(f.subarray(1)))).toString("latin1");
}

function opsOf(frame) {
  const jsonLen = new DataView(frame.buffer, frame.byteOffset).getUint32(1, true);
  return { jsonLen, ops: JSON.parse(Buffer.from(frame.subarray(5, 5 + jsonLen)).toString("utf8")).ops };
}

/** Every op the page got, in order: herdr's writes reach the server in reads of any size, so
 * one image's transmit and placement may arrive in separate frames. */
const allOps = (frames) => frames.filter((f) => f[0] === 0x01).flatMap((f) => opsOf(f).ops);
const placed = (fs) => tagged(fs) && allOps(fs).some((o) => o.t === "place");

const health = async () => (await fetch(`http://127.0.0.1:${PORT}/health`)).json();

test("a v=3 page gets a URL instead of pixels, and the URL serves them as PNG", async () => {
  let during;
  const frames = await collect("cols=80&rows=24&v=3", placed, async () => {
    during = await health();
  });
  expect(during.clients).toBe(1);
  expect(during.legacyClients).toBe(0);

  const term = terminalText(frames);
  expect(term).toContain("hello-from-pane");
  expect(term).not.toContain("\x1b_G"); /* not one APC byte reaches xterm.js */

  /* nor one pixel byte the WebSocket */
  for (const f of frames.filter((f) => f[0] === 0x01)) expect(f.length).toBe(5 + opsOf(f).jsonLen);
  const ops = allOps(frames);
  const img = ops.find((o) => o.t === "img");
  expect(img).toMatchObject({ fmt: "png", w: 4, h: 4, len: 0, url: `/img/${img.hash}` });
  expect(ops.find((o) => o.t === "ref")).toEqual({ t: "ref", id: IMG_ID, src: img.id });
  expect(ops.find((o) => o.t === "place")).toMatchObject({ id: IMG_ID, pid: 1, col: 3, row: 5, cols: 6, rows: 3 });

  const res = await fetch(`http://127.0.0.1:${PORT}${img.url}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(res.headers.get("cache-control")).toContain("immutable");
  const png = Buffer.from(await res.arrayBuffer());
  expect(png.toString("latin1", 1, 4)).toBe("PNG");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([4, 4]);

  expect((await fetch(`http://127.0.0.1:${PORT}/img/0123456789abcdef`)).status).toBe(404);
});

test("a v=2 page gets the pixels as PNG inside the frame", async () => {
  let during;
  const frames = await collect("cols=80&rows=24&v=2", placed, async () => {
    during = await health();
  });
  expect(during.legacyClients).toBe(1); /* the tab runs a bundle from before v3 */

  const term = terminalText(frames);
  expect(term).toContain("hello-from-pane");
  expect(term).toContain("\x1b[5;3H"); /* positioning stays, the page needs it */
  expect(term).not.toContain("\x1b_G");

  const ops = allOps(frames);
  const opsFrame = frames.find((f) => f[0] === 0x01 && opsOf(f).ops.some((o) => o.t === "img"));
  const { jsonLen } = opsOf(opsFrame);
  const img = ops.find((o) => o.t === "img");
  const ref = ops.find((o) => o.t === "ref");
  const place = ops.find((o) => o.t === "place");
  expect(img).toMatchObject({ fmt: "png", w: 4, h: 4 });
  expect(img.url).toBeUndefined();
  expect(ref).toEqual({ t: "ref", id: IMG_ID, src: img.id });
  expect(place).toMatchObject({ id: IMG_ID, pid: 1, col: 3, row: 5, cols: 6, rows: 3 });
  /* the raw RGBA left as PNG, riding the same frame */
  const png = Buffer.from(opsFrame.subarray(5 + jsonLen));
  expect(png.length).toBe(img.len);
  expect(png.toString("latin1", 1, 4)).toBe("PNG");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([4, 4]);
});

test("a page without a version keeps the raw PTY stream it was built against", async () => {
  const frames = await collect("cols=80&rows=24", (fs) =>
    Buffer.concat(fs.map((f) => Buffer.from(f)))
      .toString("latin1")
      .includes("\x1b_Ga=p"),
  );
  const raw = Buffer.concat(frames.map((f) => Buffer.from(f))).toString("latin1");
  expect(raw).toContain("hello-from-pane");
  expect(raw).toContain(`\x1b_Ga=t,f=32,s=4,v=4,i=${IMG_ID},q=2;`);
  expect(raw).toContain(`\x1b_Ga=p,i=${IMG_ID},p=1,c=6,r=3,z=0,C=1,q=2`);
  /* no frame tag was prepended: the stream starts with the pane's own first byte */
  expect(raw.startsWith("\x00")).toBe(false);
});

/** A socket that stays open: frames as they come, the hellos and snapshot notes (with the index
 * of the frame that follows each), and its close code. */
function openSocket(query, Socket = WebSocket) {
  const ws = new Socket(`ws://127.0.0.1:${PORT}/ws?${query}`);
  ws.binaryType = "arraybuffer";
  const frames = [];
  const hellos = [];
  const snapshots = [];
  const closed = Promise.withResolvers();
  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") return frames.push(new Uint8Array(ev.data));
    const m = JSON.parse(ev.data);
    if (m.t === "hello") hellos.push(m);
    else if (m.t === "snapshot") snapshots.push({ ...m, at: frames.length });
  };
  ws.onclose = (ev) => closed.resolve(ev.code);
  return {
    frames,
    hellos,
    snapshots,
    closed: closed.promise,
    text: () => terminalText(frames),
    async until(pred, timeoutMs = 8000) {
      const end = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > end)
          throw new Error(`timeout; text so far: ${JSON.stringify(terminalText(frames).slice(-200))}`);
        await Bun.sleep(10);
      }
    },
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    input(text) {
      ws.send(new TextEncoder().encode(text));
    },
    close() {
      ws.close();
      return Socket === WebSocket ? closed.promise : undefined;
    },
  };
}

const pidOf = (text) => /pid-(\d+);/.exec(text)?.[1];
const pidsIn = (text) => new Set([...text.matchAll(/pid-(\d+);/g)].map((m) => m[1]));
const v3 = (tab) => `cols=80&rows=24&v=3&tab=${tab}`;
const openHttp = (query) => openSocket(query, HerdrHttpSocket);
const termBytes = (frames) => frames.filter((f) => f[0] === 0x00).reduce((n, f) => n + f.length - 1, 0);
/** the snapshot's terminal frame, as text, and its image ops */
function snapshotOf(page, i = 0) {
  const { at } = page.snapshots[i];
  expect(page.frames[at][0]).toBe(0x00);
  return { screen: Buffer.from(page.frames[at].subarray(1)).toString("latin1"), ops: opsOf(page.frames[at + 1]).ops };
}

test("a tab that comes back gets its running herdr client: the screen, modes and images at once, then herdr's repaint", async () => {
  const tab = "a1".repeat(16);
  const first = openSocket(v3(tab));
  await first.until(() => first.text().includes("tail-text"));
  const pid = pidOf(first.text());
  expect(pid).toBeDefined();
  await first.close();
  await Bun.sleep(100);
  expect((await health()).parked).toBe(1);

  const back = openSocket(v3(tab));
  await back.until(() => back.text().includes(`repaint-${pid};`));
  expect(pidsIn(back.text())).toEqual(new Set([pid])); /* no new herdr client started */
  /* a reloaded page starts from nothing: a reset, the cells herdr drew, the modes it set */
  const { screen, ops } = snapshotOf(back);
  expect(screen.startsWith("\x1bc")).toBe(true);
  expect(screen).toContain("hello-from-panetail-text");
  for (const mode of ["\x1b[?1000h", "\x1b[?2004h", "\x1b[>7u"]) expect(screen).toContain(mode);
  expect(back.text().indexOf(screen)).toBeLessThan(back.text().indexOf("repaint-"));
  /* and the image herdr's id shows: by URL, where herdr placed it */
  expect(ops[0]).toEqual({ t: "reset" });
  const img = ops.find((o) => o.t === "img");
  expect(img).toMatchObject({ fmt: "png", url: `/img/${img.hash}` });
  expect(ops).toContainEqual({ t: "ref", id: IMG_ID, src: img.id });
  expect(ops).toContainEqual(expect.objectContaining({ t: "place", id: IMG_ID }));
  expect((await health()).parked).toBe(0);
  await back.close();
});

test("a page that refit while its socket was connecting gets herdr at the grid it reports", async () => {
  /* its URL has the grid from before, and its resize went out before the socket was open: what
   * it reports once open is the grid it shows */
  const page = openSocket(v3("a7".repeat(16)));
  await page.until(() => page.text().includes("tail-text"));
  page.send({ t: "metrics", cellW: 8, cellH: 16, cols: 76, rows: 22, dpr: 1 });
  await page.until(() => page.text().includes("size-22x76;"));
  await page.close();
});

test("a tab that comes back too late gets a new herdr client", async () => {
  const tab = "b2".repeat(16);
  const first = openSocket(v3(tab));
  await first.until(() => first.text().includes("tail-text"));
  const pid = pidOf(first.text());
  await first.close();
  await Bun.sleep(2000); /* HERDR_WEB_LINGER_MS is 1.5 s here */
  const late = openSocket(v3(tab));
  await late.until(() => late.text().includes("tail-text"));
  expect(pidOf(late.text())).not.toBe(pid);
  await late.close();
});

test("a second page with the same tab id takes the seat; the first is told to pick another id", async () => {
  const tab = "c3".repeat(16);
  const one = openSocket(v3(tab));
  await one.until(() => one.text().includes("tail-text"));
  const pid = pidOf(one.text());
  const two = openSocket(v3(tab));
  expect(await one.closed).toBe(4000);
  await two.until(() => two.text().includes(`repaint-${pid};`));
  expect(pidsIn(two.text())).toEqual(new Set([pid]));
  await two.close();
});

test("a tab that lost only its socket gets the frames it missed, once, and no repaint", async () => {
  const tab = "d4".repeat(16);
  const first = openSocket(v3(tab));
  await first.until(() => first.text().includes("tail-text"));
  const pid = pidOf(first.text());
  const [hello] = first.hellos;
  expect(hello).toMatchObject({ resumed: false, seq: 0 });
  const seen = hello.seq + first.frames.length;
  await first.close();
  /* the pane writes while no page is attached */
  writeFileSync(join(dir, `say-${pid}`), "while-away;");
  await Bun.sleep(400);

  const back = openSocket(`${v3(tab)}&resume=${hello.gen}.${seen}`);
  await back.until(() => back.text().includes("while-away;"));
  await Bun.sleep(300); /* a repaint, had herdr been asked for one, lands by now */
  expect(back.hellos[0]).toMatchObject({ resumed: true, gen: hello.gen, seq: seen });
  expect(back.hellos[0].missed).toBe(back.frames.length);
  const text = back.text();
  expect(text.split("while-away;").length).toBe(2);
  expect(text).not.toContain("tail-text"); /* what the page had does not come again */
  expect(text).not.toContain("repaint-");
  await back.close();
});

test("a resume the seat cannot serve gets the whole screen", async () => {
  const tab = "e5".repeat(16);
  const first = openSocket(v3(tab));
  await first.until(() => first.text().includes("tail-text"));
  const pid = pidOf(first.text());
  await first.close();
  const back = openSocket(`${v3(tab)}&resume=${"0".repeat(16)}.1`);
  await back.until(() => back.text().includes(`repaint-${pid};`));
  expect(back.hellos[0]).toMatchObject({ resumed: false, missed: 0 });
  expect(snapshotOf(back).screen).toContain("hello-from-panetail-text");
  await back.close();
});

test.each([
  ["WebSocket", openSocket],
  ["HTTP", openHttp],
])("%s flow control snapshots a page that falls behind, then resumes frames", async (transport, open) => {
  const tab = (transport === "HTTP" ? "f7" : "f6").repeat(16);
  const page = open(v3(tab));
  try {
    await page.until(() => page.text().includes("tail-text"));
    const pid = pidOf(page.text());
    page.send({ t: "ack", n: termBytes(page.frames) }); /* this page acks: flow control on */

    /* far more than the page may leave unparsed (16 KB here), then a line */
    writeFileSync(join(dir, `say-${pid}`), "x".repeat(1024 * 1024) + "\nafter-the-flood;");
    await Bun.sleep(1000);
    const parsed = termBytes(page.frames);
    /* frames stopped while the page had not acked them: it got a small part of the flood (one
     * PTY read may come as a single frame of 100+ KB, so where they stop is not exact) */
    expect(parsed).toBeLessThan(512 * 1024);
    expect(page.text()).not.toContain("after-the-flood;");

    page.send({ t: "ack", n: parsed }); /* caught up */
    await page.until(() => page.snapshots.length === 1 && page.frames.length > page.snapshots[0].at + 1);
    expect(snapshotOf(page).screen).toContain("after-the-flood;");
    expect(termBytes(page.frames)).toBeLessThan(parsed + 64 * 1024); /* the rest of the flood never came */

    /* the stream goes on from the snapshot */
    page.send({ t: "ack", n: termBytes(page.frames) });
    writeFileSync(join(dir, `say-${pid}`), "next-line;");
    await page.until(() => page.text().includes("next-line;"));
  } finally {
    await page.close();
    await untilHealth(({ clients }) => clients === 0);
  }
});

/** Whether a WebSocket to the mirror opens with these request headers. */
function opens(headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?cols=80&rows=24&v=3`, { headers });
    ws.onopen = () => {
      ws.close();
      resolve(true);
    };
    ws.onerror = () => resolve(false);
  });
}

/* Auth is off here, as on a LAN that trusts itself. Then only the Origin check keeps a page of
 * another site, open in the user's own browser, from driving the terminal: browsers apply no
 * same-origin rule to a WebSocket or to a plain POST. */
test("a page of another site can neither open the terminal nor upload a file", async () => {
  const foreign = { Origin: "http://attacker.example" };
  expect(await opens(foreign)).toBe(false);
  const upload = await fetch(`http://127.0.0.1:${PORT}/paste?name=a.txt`, {
    method: "POST",
    headers: foreign,
    body: "x",
  });
  expect(upload.status).toBe(403);
});

test("the mirror's own page, same origin, gets in", async () => {
  expect(await opens({ Origin: `http://127.0.0.1:${PORT}` })).toBe(true);
});

const endpoint = (path) => `http://127.0.0.1:${PORT}/h/${path}`;
const post = (path, init) => fetch(endpoint(path), { method: "POST", ...init });

async function untilHealth(pred) {
  const deadline = Date.now() + 2000;
  for (;;) {
    const counts = await health();
    if (pred(counts)) return counts;
    if (Date.now() > deadline) throw new Error(`unexpected health counters: ${JSON.stringify(counts)}`);
    await Bun.sleep(10);
  }
}

test("HTTP hello precedes the same tagged frames and image operations as WebSocket", async () => {
  const page = openHttp("cols=80&rows=24&v=3");
  try {
    await page.until(() => placed(page.frames) && page.text().includes("tail-text"));
    expect(page.hellos[0]).toMatchObject({ resumed: false, seq: 0, missed: 0 });
    const ws = await collect(
      "cols=80&rows=24&v=3",
      (frames) => placed(frames) && terminalText(frames).includes("tail-text"),
    );
    const withoutPid = (text) => text.replace(/pid-\d+;/, "");
    expect(withoutPid(page.text())).toBe(withoutPid(terminalText(ws)));
    expect(allOps(page.frames)).toEqual(allOps(ws));
    const img = allOps(page.frames).find((op) => op.t === "img");
    expect(img.url).toBe(`/img/${img.hash}`);
    expect((await fetch(`http://127.0.0.1:${PORT}${img.url}`)).headers.get("content-type")).toBe("image/png");

    const pid = pidOf(page.text());
    page.input("from-http\n");
    page.send({ t: "resize", cols: 85, rows: 25 });
    await page.until(() => page.text().includes("from-http") && page.text().includes(`repaint-${pid};`));
    expect(await untilHealth(({ clients }) => clients === 1)).toMatchObject({ clients: 1, httpClients: 1 });
  } finally {
    page.close();
    await untilHealth(({ httpClients }) => httpClients === 0);
  }
});

test("an HTTP tab resumes the running seat and receives only the frames it missed", async () => {
  const query = v3("91".repeat(16));
  const first = openHttp(query);
  let back;
  try {
    await first.until(() => first.text().includes("tail-text"));
    const pid = pidOf(first.text());
    const [hello] = first.hellos;
    const seen = hello.seq + first.frames.length;
    first.close();
    await untilHealth(({ httpClients }) => httpClients === 0);
    writeFileSync(join(dir, `say-${pid}`), "http-while-away;");
    await Bun.sleep(300);

    back = openHttp(`${query}&resume=${hello.gen}.${seen}`);
    await back.until(() => back.text().includes("http-while-away;"));
    await Bun.sleep(200);
    expect(back.hellos[0]).toMatchObject({ resumed: true, gen: hello.gen, seq: seen, missed: back.frames.length });
    expect(back.text()).toBe("http-while-away;");
    expect(back.snapshots).toHaveLength(0);
  } finally {
    first.close();
    back?.close();
    await untilHealth(({ httpClients }) => httpClients === 0);
  }
});

test("HTTP and WebSocket can each take over the same seat and receive 4000 when displaced", async () => {
  const query = v3("92".repeat(16));
  const ws = openSocket(query);
  let http;
  let back;
  try {
    await ws.until(() => ws.text().includes("tail-text"));
    const pid = pidOf(ws.text());
    http = openHttp(query);
    expect(await ws.closed).toBe(4000);
    await http.until(() => http.text().includes(`repaint-${pid};`));
    expect(snapshotOf(http).screen).toContain("hello-from-panetail-text");
    back = openSocket(query);
    expect(await http.closed).toBe(4000);
    await back.until(() => back.text().includes(`repaint-${pid};`));
    expect(pidsIn(back.text())).toEqual(new Set([pid]));
  } finally {
    http?.close();
    if (back) await back.close();
    await ws.close();
  }
});

test("a removed HTTP session still reports that it was taken over", async () => {
  const query = v3("93".repeat(16));
  const opened = await post("open?" + query);
  expect(opened.status).toBe(200);
  const { sid } = await opened.json();
  const ws = openSocket(query);
  try {
    await ws.until(() => ws.hellos.length === 1);
    let after = 0;
    for (;;) {
      const res = await fetch(endpoint(`poll?sid=${sid}&after=${after}`));
      if (res.status === 410) {
        expect(res.headers.get("x-herdr-close-code")).toBe("4000");
        break;
      }
      expect(res.status).toBe(200);
      after += [...decodeRecords(new Uint8Array(await res.arrayBuffer()))].length;
    }
    const send = await post(`send?sid=${sid}&from=0`);
    expect(send.status).toBe(410);
    expect(send.headers.get("x-herdr-close-code")).toBe("4000");
  } finally {
    await post(`close?sid=${sid}`);
    await ws.close();
  }
});

test("a removed HTTP session still reports a normal close", async () => {
  const { sid } = await (await post("open?v=3")).json();
  expect((await post(`close?sid=${sid}`)).status).toBe(204);
  const poll = (after) => fetch(endpoint(`poll?sid=${sid}&after=${after}`));
  const res = await poll(0);
  expect(res.status).toBe(200);
  const count = [...decodeRecords(new Uint8Array(await res.arrayBuffer()))].length;
  const gone = await poll(count);
  expect(gone.status).toBe(410);
  expect(gone.headers.get("x-herdr-close-code")).toBe("1000");
});

test("HTTP routes check origin, version, session identity and send size", async () => {
  const foreign = { Origin: "http://foreign.example" };
  for (const [path, method] of [
    ["open?v=3", "POST"],
    ["poll", "GET"],
    ["send", "POST"],
    ["close", "POST"],
  ]) {
    const res = await fetch(endpoint(path), { method, headers: foreign });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
  expect((await post("open?v=2")).status).toBe(400);
  expect((await fetch(endpoint("poll?sid=unknown&after=0"))).status).toBe(410);
  expect((await post("send?sid=unknown&from=0")).status).toBe(410);
  expect((await post("close?sid=unknown")).status).toBe(204);

  const res = await post("open?v=3");
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const { sid, hold } = await res.json();
  expect(sid).toMatch(/^[0-9a-f]{32}$/);
  expect(hold).toBe(50);
  try {
    const poll = await fetch(endpoint(`poll?sid=${sid}&after=0`));
    const [hello] = [...decodeRecords(new Uint8Array(await poll.arrayBuffer()))];
    expect(JSON.parse(new TextDecoder().decode(hello.payload)).t).toBe("hello");
    expect(poll.headers.get("content-type")).toBe("application/octet-stream");
    const send = (body, from) =>
      post(`send?sid=${sid}&from=${from}`, {
        body,
        headers: { "content-type": "application/octet-stream" },
      });
    expect((await send(new Uint8Array(HTTP_BATCH_BYTES + 1), 0)).status).toBe(413);
    expect((await send(encodeRecord(BINARY, Uint8Array.of(120)), 2)).status).toBe(409);
  } finally {
    expect((await post(`close?sid=${sid}`)).status).toBe(204);
    expect((await post(`close?sid=${sid}`)).status).toBe(204);
  }
});

test("HTTP and WebSocket share the active client limit", async () => {
  const sessions = [];
  const ws = openSocket("v=3");
  try {
    await ws.until(() => ws.hellos.length === 1);
    const probe = () => fetch(`http://127.0.0.1:${PORT}/ws?v=3`);
    const available = await probe();
    const status = await health();
    expect(status.httpTransport).toBe(true);
    expect(available.status).toBe(400);
    expect(available.headers.get("x-herdr-web-instance")).toBe(status.instance);
    for (let i = 0; i < 5; i++) {
      const res = await post("open?v=3");
      expect(res.status).toBe(200);
      sessions.push((await res.json()).sid);
    }
    expect(await health()).toMatchObject({ clients: 6, httpClients: 5 });
    expect((await post("open?v=3")).status).toBe(429);
    expect(await opens({})).toBe(false);
    const full = await probe();
    expect(full.status).toBe(429);
    expect(full.headers.has("x-herdr-web-instance")).toBe(false);
  } finally {
    await Promise.all(sessions.map((sid) => post(`close?sid=${sid}`)));
    await ws.close();
  }
});

test("each HTTP route authenticates independently using the query token or cookie", async () => {
  const port = PORT + 1000;
  const token = "test-http-token";
  const tokenFile = join(dir, "http-token");
  writeFileSync(tokenFile, token);
  const mirror = startMirror(port, { HERDR_WEB_AUTH: "token", HERDR_WEB_TOKEN_FILE: tokenFile });
  const request = (path, options) => fetch(`http://127.0.0.1:${port}/${path}`, options);
  try {
    await waitForMirror(port);
    expect((await request("h/open?v=3", { method: "POST" })).status).toBe(403);
    const res = await request(`h/open?v=3&token=${token}`, { method: "POST" });
    expect(res.status).toBe(200);
    const { sid } = await res.json();
    for (const [route, method] of [
      ["poll", "GET"],
      ["send", "POST"],
      ["close", "POST"],
    ]) {
      expect((await request(`h/${route}?sid=${sid}&after=0&from=0`, { method })).status).toBe(403);
    }
    const headers = { Cookie: `herdr_web_token=${token}` };
    expect((await request(`h/poll?sid=${sid}&after=0`, { headers })).status).toBe(200);
    expect((await request(`h/close?sid=${sid}`, { method: "POST", headers })).status).toBe(204);
  } finally {
    mirror.kill();
    await mirror.exited;
  }
});

test("turning HTTP transport off disables all HTTP routes", async () => {
  const port = PORT + 2000;
  const mirror = startMirror(port, { HERDR_WEB_HTTP_TRANSPORT: "off", HERDR_WEB_AUTH: "token" });
  try {
    await waitForMirror(port);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect((await health.json()).httpTransport).toBe(false);
    for (const [path, method] of [
      ["open", "POST"],
      ["poll", "GET"],
      ["send", "POST"],
      ["close", "POST"],
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}/h/${path}`, { method, headers: { Origin: "null" } });
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  } finally {
    mirror.kill();
    await mirror.exited;
  }
});
