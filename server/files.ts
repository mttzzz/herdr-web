/*
 * File download: browse the herdr machine from the page and save a file locally.
 *
 * Everything reachable lives under the download roots (HERDR_WEB_DOWNLOAD_ROOTS, `$HOME` by
 * default). A path is judged by its realpath, so `..` and symlinks pointing outside are
 * refused the same way. An authenticated page already drives a full shell, so this exposes
 * nothing the terminal could not `cat`; the roots keep the feature to what it is for.
 */
import { realpathSync, statSync } from "node:fs";
import { access, constants, lstat, readdir, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

export type EntryType = "file" | "dir" | "other" | "denied";
export interface Entry {
  name: string;
  type: EntryType;
  size: number;
  mtime: number;
}
export interface Listing {
  path: string;
  parent: string | null;
  /** set when the request named a file: its name, in `path` (the file's folder) */
  select?: string;
  entries: Entry[];
}
export type Fail = { ok: false; status: number; error: string };
export type Resolved = { ok: true; real: string; st: Stats } | Fail;

/** `off` → null (feature disabled). Otherwise `:`-separated absolute paths, realpath'd;
 * missing ones are skipped (and reported through `warn`). Nothing usable → null. */
export function parseRoots(
  raw: string | undefined,
  home: string,
  warn: (msg: string) => void = () => {},
): string[] | null {
  const spec = (raw ?? "").trim();
  if (spec.toLowerCase() === "off") return null;
  const roots: string[] = [];
  for (const p of (spec || home)
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!p.startsWith("/")) {
      warn(`download root is not an absolute path, skipped: ${p}`);
      continue;
    }
    try {
      const real = realpathSync(p);
      if (!statSync(real).isDirectory()) {
        warn(`download root is not a directory, skipped: ${p}`);
        continue;
      }
      if (!roots.includes(real)) roots.push(real);
    } catch {
      warn(`download root does not exist, skipped: ${p}`);
    }
  }
  return roots.length ? roots : null;
}

export function within(roots: string[], real: string): boolean {
  return roots.some((r) => real === r || real.startsWith(r === "/" ? "/" : r + "/"));
}

function fsFail(err: unknown): Fail {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") return { ok: false, status: 403, error: "permission denied" };
  return { ok: false, status: 404, error: "no such file or directory" };
}

/** The gate both endpoints go through: absolute, exists, realpath inside the roots. */
export async function resolveAllowed(roots: string[], path: string | null): Promise<Resolved> {
  if (!path || !path.startsWith("/")) return { ok: false, status: 400, error: "not an absolute path" };
  let real: string;
  try {
    real = await realpath(path);
  } catch (err) {
    return fsFail(err);
  }
  if (!within(roots, real)) return { ok: false, status: 403, error: "outside the download roots" };
  try {
    return { ok: true, real, st: await stat(real) };
  } catch (err) {
    return fsFail(err);
  }
}

/** A regular file the server may send, or why not. */
export async function resolveFile(
  roots: string[],
  path: string | null,
): Promise<(Exclude<Resolved, Fail> & { name: string }) | Fail> {
  const r = await resolveAllowed(roots, path);
  if (!r.ok) return r;
  if (!r.st.isFile()) return { ok: false, status: 400, error: "not a regular file" };
  try {
    await access(r.real, constants.R_OK);
  } catch (err) {
    return fsFail(err);
  }
  return { ...r, name: basename(path ?? r.real) };
}

const typeOf = (st: Stats): EntryType => (st.isFile() ? "file" : st.isDirectory() ? "dir" : "other");

async function entryOf(roots: string[], dir: string, name: string): Promise<Entry> {
  const p = join(dir, name);
  try {
    const lst = await lstat(p);
    let st = lst;
    if (lst.isSymbolicLink()) {
      const real = await realpath(p);
      if (!within(roots, real)) return { name, type: "denied", size: 0, mtime: 0 };
      st = await stat(real);
      if (st.isFile() || st.isDirectory()) {
        await access(real, st.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK);
      }
    }
    return { name, type: typeOf(st), size: st.isDirectory() ? 0 : st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return { name, type: "denied", size: 0, mtime: 0 };
  }
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const BATCH = 512;

/** One folder level, complete (no cap), folders first, then by name. `path` naming a file
 * can select the file when the path bar explicitly requests it. */
export async function listDir(
  roots: string[],
  path: string,
  selectFile = false,
): Promise<{ ok: true; listing: Listing } | Fail> {
  const r = await resolveAllowed(roots, path);
  if (!r.ok) return r;
  let dir = r.real;
  let select: string | undefined;
  if (!r.st.isDirectory()) {
    if (!selectFile || !r.st.isFile()) return { ok: false, status: 400, error: "not a directory" };
    dir = dirname(r.real);
    select = basename(r.real);
    // An in-root symlink can be revealed in the directory the user typed.
    const requestedDir = await resolveAllowed(roots, dirname(path));
    if (requestedDir.ok) {
      dir = requestedDir.real;
      select = basename(path);
    }
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    return fsFail(err);
  }
  const entries: Entry[] = [];
  for (let i = 0; i < names.length; i += BATCH) {
    entries.push(...(await Promise.all(names.slice(i, i + BATCH).map((n) => entryOf(roots, dir, n)))));
  }
  entries.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || collator.compare(a.name, b.name));
  const up = dirname(dir);
  const parent = roots.includes(dir) || !within(roots, up) ? null : up;
  const listing: Listing = { path: dir, parent, entries };
  if (select !== undefined) listing.select = select;
  return { ok: true, listing };
}

/** RFC 6266: a quoted ASCII fallback for old clients, `filename*` for the real name. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Where the browser opens: the focused pane's working directory (what runs in it, else its
 * shell's), when herdr can tell and it is inside the roots; the first root otherwise. */
export async function startDir(roots: string[], herdrBin: string, session: string, timeoutMs = 2000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cmd = [herdrBin];
    if (session) cmd.push("--session", session);
    cmd.push("pane", "list");
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const command = Promise.all([proc.exited, new Response(proc.stdout).text()]);
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
        proc.kill("SIGKILL");
      }, timeoutMs);
    });
    const result = await Promise.race([command, timeout]);
    if (result?.[0] === 0) {
      const panes = JSON.parse(result[1])?.result?.panes;
      const focused = Array.isArray(panes) ? panes.find((pane) => pane?.focused === true) : null;
      const cwd = focused?.foreground_cwd || focused?.cwd;
      if (typeof cwd === "string") {
        const r = await resolveAllowed(roots, cwd);
        if (r.ok && r.st.isDirectory()) {
          await access(r.real, constants.R_OK | constants.X_OK);
          return r.real;
        }
      }
    }
  } catch {
    // An unavailable herdr command or working directory just falls back.
  } finally {
    clearTimeout(timer);
  }
  return roots[0];
}
