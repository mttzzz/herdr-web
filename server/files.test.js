import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { contentDisposition, listDir, parseRoots, resolveFile, startDir, within } from "./files.ts";

/* The server answers with real paths, and on macOS the temporary directory is behind a symlink. */
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "herdr-web-files-")));
const root = join(tmp, "root");
const outside = join(tmp, "outside");

beforeAll(() => {
  mkdirSync(join(root, "proj/sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "proj/report.pdf"), "pdf");
  writeFileSync(join(root, "proj/.env"), "secret=1");
  writeFileSync(join(root, "proj/b10.txt"), "");
  writeFileSync(join(root, "proj/b9.txt"), "");
  writeFileSync(join(outside, "secret.txt"), "nope");
  symlinkSync(join(outside, "secret.txt"), join(root, "proj/escape"));
  symlinkSync(join(root, "proj/report.pdf"), join(root, "proj/inside"));
  symlinkSync(join(root, "proj/sub"), join(root, "proj/subLink"));
  execFileSync("mkfifo", [join(root, "proj/fifo")]);
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("parseRoots", () => {
  test("defaults to home", () => {
    expect(parseRoots(undefined, root)).toEqual([root]);
    expect(parseRoots("", root)).toEqual([root]);
  });
  test("off disables", () => {
    expect(parseRoots("off", root)).toBeNull();
    expect(parseRoots("OFF", root)).toBeNull();
  });
  test("list, skipping relative and missing paths", () => {
    const warns = [];
    const got = parseRoots(`${root}:relative:${join(tmp, "missing")}:${outside}:${root}`, "/", (m) => warns.push(m));
    expect(got).toEqual([root, outside]);
    expect(warns.length).toBe(2);
  });
  test("nothing usable disables", () => {
    expect(parseRoots(join(tmp, "missing"), "/")).toBeNull();
    expect(parseRoots(join(root, "proj/report.pdf"), "/")).toBeNull();
  });
});

test("within", () => {
  expect(within(["/home/u"], "/home/u")).toBe(true);
  expect(within(["/home/u"], "/home/u/a")).toBe(true);
  expect(within(["/home/u"], "/home/user")).toBe(false);
  expect(within(["/"], "/etc")).toBe(true);
});

describe("resolveFile", () => {
  const roots = [root];
  test("regular file inside", async () => {
    const r = await resolveFile(roots, join(root, "proj/report.pdf"));
    expect(r.ok).toBe(true);
  });
  test("symlink to a file inside is fine", async () => {
    const r = await resolveFile(roots, join(root, "proj/inside"));
    expect(r.ok && r.real).toBe(join(root, "proj/report.pdf"));
  });
  test.each([
    ["relative path", "proj/report.pdf", 400],
    ["missing path", null, 400],
    ["outside", join(outside, "secret.txt"), 403],
    ["dot-dot out", `${root}/../outside/secret.txt`, 403],
    ["symlink out", join(root, "proj/escape"), 403],
    ["not found", join(root, "nope"), 404],
    ["directory", join(root, "proj"), 400],
    ["fifo", join(root, "proj/fifo"), 400],
  ])("%s (%p) → %d", async (_, path, status) => {
    const r = await resolveFile(roots, path);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(status);
  });
  test("unreadable file → 403", async () => {
    if (process.getuid?.() === 0) return; /* root reads anything */
    const p = join(root, "proj/locked");
    writeFileSync(p, "x");
    chmodSync(p, 0o000);
    const r = await resolveFile(roots, p);
    expect(r.ok ? 200 : r.status).toBe(403);
    rmSync(p);
  });
});

describe("listDir", () => {
  const roots = [root];
  test("one level, folders first, natural order, hidden files included", async () => {
    const r = await listDir(roots, join(root, "proj"));
    expect(r.ok).toBe(true);
    const { listing } = r;
    expect(listing.path).toBe(join(root, "proj"));
    expect(listing.parent).toBe(root);
    const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));
    expect(
      listing.entries
        .slice(0, 2)
        .map((e) => e.name)
        .sort(),
    ).toEqual(["sub", "subLink"]);
    expect(byName[".env"].type).toBe("file");
    expect(byName["report.pdf"]).toMatchObject({ type: "file", size: 3 });
    expect(byName.escape.type).toBe("denied");
    expect(byName.inside.type).toBe("file");
    expect(byName.fifo.type).toBe("other");
    const names = listing.entries.map((e) => e.name);
    expect(names.indexOf("b9.txt")).toBeLessThan(names.indexOf("b10.txt"));
  });
  test("top of the roots has no parent", async () => {
    const r = await listDir(roots, root);
    expect(r.ok && r.listing.parent).toBeNull();
    const nested = join(root, "proj/sub");
    const inner = await listDir([root, nested], nested);
    expect(inner.ok && inner.listing.parent).toBeNull();
  });
  test("a file's path lists its folder and selects it", async () => {
    const file = join(root, "proj/report.pdf");
    expect(await listDir(roots, file)).toMatchObject({ ok: false, status: 400 });
    const r = await listDir(roots, file, true);
    expect(r.ok && r.listing.path).toBe(join(root, "proj"));
    expect(r.ok && r.listing.select).toBe("report.pdf");
    const alias = await listDir(roots, join(root, "proj/inside"), true);
    expect(alias.ok && alias.listing.select).toBe("inside");
    expect(await listDir(roots, join(root, "proj/fifo"), true)).toMatchObject({ ok: false, status: 400 });
  });
  test("outside → 403", async () => {
    const r = await listDir(roots, outside);
    expect(r.ok ? 200 : r.status).toBe(403);
  });
  test("a folder larger than one batch of stats arrives whole", async () => {
    const big = join(root, "big");
    mkdirSync(big);
    for (let i = 0; i < 1200; i++) writeFileSync(join(big, `f${i}`), "");
    const r = await listDir(roots, big);
    expect(r.ok && r.listing.entries.length).toBe(1200);
    expect(r.ok && r.listing.entries.at(-1).name).toBe("f1199");
  });
});

test("contentDisposition", () => {
  expect(contentDisposition("report.pdf")).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`);
  expect(contentDisposition('报告 "1".pdf')).toBe(
    `attachment; filename="__ _1_.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%221%22.pdf`,
  );
});

describe("startDir", () => {
  function fake(json, after = "") {
    const p = join(tmp, `fake-${Math.random().toString(36).slice(2)}.sh`);
    writeFileSync(p, `#!/bin/sh\ncat <<'EOF'\n${json}\nEOF\n${after}\n`);
    chmodSync(p, 0o755);
    return p;
  }
  const roots = [root];
  test("focused pane's foreground cwd", async () => {
    const bin = fake(
      JSON.stringify({
        result: {
          panes: [
            { focused: false, cwd: join(root, "proj/sub") },
            { focused: true, cwd: root, foreground_cwd: join(root, "proj") },
          ],
        },
      }),
    );
    expect(await startDir(roots, bin, "")).toBe(join(root, "proj"));
  });
  test("falls back to the pane's cwd, then the first root", async () => {
    const noFg = fake(JSON.stringify({ result: { panes: [{ focused: true, cwd: join(root, "proj") }] } }));
    const outsideFg = fake(
      JSON.stringify({ result: { panes: [{ focused: true, cwd: join(root, "proj"), foreground_cwd: outside }] } }),
    );
    expect(await startDir(roots, noFg, "")).toBe(join(root, "proj"));
    expect(await startDir(roots, outsideFg, "")).toBe(root);
    const outsideAll = fake(JSON.stringify({ result: { panes: [{ focused: true, cwd: outside }] } }));
    expect(await startDir(roots, outsideAll, "")).toBe(root);
    expect(await startDir(roots, fake("garbage"), "")).toBe(root);
    expect(await startDir(roots, join(tmp, "no-such-herdr"), "")).toBe(root);
  });
  test("nonzero exit and timeout both fall back", async () => {
    const json = JSON.stringify({ result: { panes: [{ focused: true, cwd: join(root, "proj") }] } });
    expect(await startDir(roots, fake(json, "exit 1"), "")).toBe(root);
    expect(await startDir(roots, fake(json, "exec sleep 30"), "", 100)).toBe(root);
  });
});
