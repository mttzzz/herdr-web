/*
 * File download end to end: a real server with a token, a temporary download root and a fake
 * herdr whose `pane list` puts the focused pane in root/proj.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Listing } from './wire.ts'

const ROOT = join(import.meta.dir, '..')
const PORT = 19000 + Math.floor(Math.random() * 1000)
const PORT_OFF = PORT + 1000
const BASE = `http://127.0.0.1:${PORT}`
/* real path: see files.test.ts */
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-web-dl-')))
const root = join(dir, 'root')
const TOKEN = 't'.repeat(32)
const NAME = '报告 1.pdf'
const BODY = randomBytes(3 * 1024 * 1024 + 7)
const procs: Bun.Subprocess[] = []

async function start(port: number, extraEnv: Record<string, string>) {
  const proc = Bun.spawn(['bun', join(ROOT, 'server/server.ts')], {
    env: {
      ...process.env,
      HERDR_WEB_PORT: String(port),
      HERDR_WEB_HOST: '127.0.0.1',
      HERDR_WEB_AUTH: 'token',
      HERDR_WEB_SESSION: 'download-test',
      HERDR_WEB_STATE_DIR: join(dir, `state-${port}`),
      HERDR_WEB_TOKEN_FILE: join(dir, 'token'),
      HERDR_BIN_PATH: join(dir, 'fake-herdr.sh'),
      HERDR_CONFIG_PATH: join(dir, 'missing-config.toml'),
      ...extraEnv,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  procs.push(proc)
  const deadline = Date.now() + 15000
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return
    } catch {}
    if (Date.now() > deadline) throw new Error('mirror did not start')
    await Bun.sleep(100)
  }
}

beforeAll(async () => {
  mkdirSync(join(root, 'proj'), { recursive: true })
  writeFileSync(join(root, 'proj', NAME), BODY)
  writeFileSync(join(root, 'proj/.env'), 'hidden fixture')
  writeFileSync(join(root, 'proj/empty.log'), '')
  execFileSync('mkfifo', [join(root, 'proj/fifo')])
  writeFileSync(join(dir, 'outside.txt'), 'outside')
  symlinkSync(join(dir, 'outside.txt'), join(root, 'proj/escape'))
  writeFileSync(join(dir, 'token'), TOKEN, { mode: 0o600 })
  writeFileSync(
    join(dir, 'fake-herdr.sh'),
    `#!/bin/sh\n[ "$*" = "--session download-test pane list" ] || exit 1\necho '${JSON.stringify({
      result: { panes: [{ focused: true, cwd: root, foreground_cwd: join(root, 'proj') }] },
    })}'\n`,
  )
  chmodSync(join(dir, 'fake-herdr.sh'), 0o755)
  await start(PORT, { HERDR_WEB_DOWNLOAD_ROOTS: root })
  await start(PORT_OFF, { HERDR_WEB_DOWNLOAD_ROOTS: 'off' })
})

afterAll(() => {
  for (const p of procs) {
    try {
      p.kill()
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true })
})

const q = (path?: string) => (path === undefined ? `token=${TOKEN}` : `token=${TOKEN}&path=${encodeURIComponent(path)}`)
const sha = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex')

test("list opens at the focused pane's working directory", async () => {
  const res = await fetch(`${BASE}/files/list?${q()}`)
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  const listing = (await res.json()) as Listing
  expect(listing.path).toBe(join(root, 'proj'))
  expect(listing.parent).toBe(root)
  const file = listing.entries.find((e) => e.name === NAME)
  expect(file).toMatchObject({ type: 'file', size: BODY.length })
  expect(listing.entries.find((e) => e.name === '.env')?.type).toBe('file')
  expect(listing.entries.find((e) => e.name === 'escape')?.type).toBe('denied')
})

test('download is byte-identical, an attachment with the UTF-8 name', async () => {
  const res = await fetch(`${BASE}/download?${q(join(root, 'proj', NAME))}`)
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('content-type')).toBe('application/octet-stream')
  expect(res.headers.get('content-length')).toBe(String(BODY.length))
  expect(res.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(NAME)}`)
  const got = Buffer.from(await res.arrayBuffer())
  expect(sha(got)).toBe(sha(readFileSync(join(root, 'proj', NAME))))
})

test('an empty file is a file, not a 204 the browser would drop', async () => {
  const res = await fetch(`${BASE}/download?${q(join(root, 'proj/empty.log'))}`)
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toContain('empty.log')
  expect(await res.text()).toBe('')
})

test('HEAD checks without a body', async () => {
  const ok = await fetch(`${BASE}/download?${q(join(root, 'proj', NAME))}`, { method: 'HEAD' })
  expect(ok.status).toBe(200)
  expect(ok.headers.get('content-length')).toBe(String(BODY.length))
  const bad = await fetch(`${BASE}/download?${q(join(root, 'proj/escape'))}`, { method: 'HEAD' })
  expect(bad.status).toBe(403)
  expect(bad.headers.get('x-herdr-web-error')).toBe('outside the download roots')
})

test('no token, no cookie → 403', async () => {
  expect((await fetch(`${BASE}/files/list`)).status).toBe(403)
  expect((await fetch(`${BASE}/files/list`, { method: 'HEAD' })).status).toBe(403)
  expect((await fetch(`${BASE}/download?path=${encodeURIComponent(join(root, 'proj', NAME))}`)).status).toBe(403)
})

test('the cookie works too', async () => {
  const headers = { cookie: `herdr_web_token=${TOKEN}` }
  const list = await fetch(`${BASE}/files/list?path=${encodeURIComponent(root)}`, { headers })
  expect(list.status).toBe(200)
  const path = encodeURIComponent(join(root, 'proj/.env'))
  const download = await fetch(`${BASE}/download?path=${path}`, { headers })
  expect(download.status).toBe(200)
  expect(await download.text()).toBe('hidden fixture')
})

test('nothing outside the roots', async () => {
  for (const path of ['/etc/passwd', `${root}/../outside.txt`, join(root, 'proj/escape'), dir]) {
    expect((await fetch(`${BASE}/download?${q(path)}`)).status).toBe(403)
  }
  expect((await fetch(`${BASE}/files/list?${q(dir)}`)).status).toBe(403)
})

test('folders are not downloads; relative paths are refused', async () => {
  expect((await fetch(`${BASE}/download?${q(join(root, 'proj'))}`)).status).toBe(400)
  expect((await fetch(`${BASE}/download?${q(join(root, 'proj/fifo'))}`)).status).toBe(400)
  expect((await fetch(`${BASE}/download?${q('proj/x')}`)).status).toBe(400)
  expect((await fetch(`${BASE}/download?${q(join(root, 'nope'))}`)).status).toBe(404)
})

test("only explicit selection opens a regular file's parent", async () => {
  const url = `${BASE}/files/list?${q(join(root, 'proj', NAME))}`
  expect((await fetch(url)).status).toBe(400)
  const res = await fetch(`${url}&select=1`)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ path: join(root, 'proj'), select: NAME })
})

test('a foreign Origin is refused', async () => {
  const headers = { origin: 'https://other.example' }
  expect((await fetch(`${BASE}/files/list?${q()}`, { headers })).status).toBe(403)
  expect((await fetch(`${BASE}/download?${q(join(root, 'proj', NAME))}`, { headers })).status).toBe(403)
})

test('only GET and HEAD', async () => {
  expect((await fetch(`${BASE}/download?${q(join(root, 'proj', NAME))}`, { method: 'POST' })).status).toBe(405)
})

test('HERDR_WEB_DOWNLOAD_ROOTS=off → uncached 404 before auth', async () => {
  const off = `http://127.0.0.1:${PORT_OFF}`
  for (const endpoint of ['/files/list', '/download']) {
    const res = await fetch(off + endpoint)
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect((await fetch(off + endpoint, { method: 'HEAD' })).status).toBe(404)
  }
})
