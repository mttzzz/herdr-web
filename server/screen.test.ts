/*
 * A snapshot has to fit the page it is for: a page of the seat's grid that writes it shows the
 * screen a terminal of that grid would show, row for row. The page here is @xterm/headless with
 * the page's options.
 */
import { describe, expect, test } from 'bun:test'

import { Terminal } from '@xterm/headless'

import { createScreen } from './screen.ts'

const ENC = new TextEncoder()
const ROWS = 10

/** Letters to the last column, a different run on every row (and every `salt`). */
const row = (y: number, cols: number, salt = 0) =>
  Array.from({ length: cols }, (_, x) => String.fromCharCode(0x41 + ((x + y + salt) % 26))).join('')
/** What herdr writes: the alternate screen, every row from its first column to its last. */
const frame = (cols: number, salt = 0) =>
  ENC.encode(Array.from({ length: ROWS }, (_, y) => `\x1b[${y + 1};1H${row(y, cols, salt)}`).join(''))

/** The rows a fresh page of `cols` shows after writing the snapshot, and how many of them wrapped. */
async function pageShows(snapshot: Uint8Array, cols: number) {
  const page = new Terminal({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const { promise, resolve } = Promise.withResolvers()
  page.write(snapshot, resolve)
  await promise
  const lines = Array.from({ length: ROWS }, (_, y) => page.buffer.active.getLine(y)!)
  const shown = { rows: lines.map((l) => l.translateToString(true)), wrapped: lines.filter((l) => l.isWrapped).length }
  page.dispose()
  return shown
}

describe('screen snapshot after the grid changed', () => {
  test("a tab back narrower gets herdr's repaint and nothing past its edge", async () => {
    const screen = createScreen(100, ROWS)
    screen.write(ENC.encode('\x1b[?1049h'))
    screen.write(frame(100))
    await screen.snapshot() /* parsed, long before the tab comes back */
    screen.resize(96, ROWS)
    screen.write(frame(96, 1)) /* herdr repaints at the new width */
    expect(await pageShows(await screen.snapshot(), 96)).toEqual({
      rows: Array.from({ length: ROWS }, (_, y) => row(y, 96, 1)),
      wrapped: 0,
    })
    screen.dispose()
  })

  test('bytes written before a resize are drawn on the grid they were meant for', async () => {
    const screen = createScreen(100, ROWS)
    screen.write(ENC.encode('\x1b[?1049h'))
    screen.write(frame(100)) /* not parsed yet when the resize comes */
    screen.resize(96, ROWS)
    expect(await pageShows(await screen.snapshot(), 96)).toEqual({
      rows: Array.from({ length: ROWS }, (_, y) => row(y, 96)),
      wrapped: 0,
    })
    screen.dispose()
  })
})
