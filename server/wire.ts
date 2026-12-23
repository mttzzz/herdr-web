/*
 * What the server and the page tell each other, as types: the image operations of an ops frame
 * (tag 0x01; made by kitty-stream.ts, drawn by web/kitty-view.js) and a folder listing (made by
 * files.ts, shown by web/app.js). Types only, so the page's type check can read them without
 * the server's code.
 */

export type ImgFmt = 'png' | 'rgb' | 'rgba'

export type Op =
  /** new pixels the page stores under `id`, a page key: always negative, so it never
   * collides with a herdr image id; the payload follows in `payloads`, in op order.
   * `hash` names the pixel content (xxHash64, 16 hex digits): the same pixels always get
   * the same name, whichever client, connection or image id they arrive under. `url` is
   * set by the server when the page fetches the pixels over HTTP instead of the frame. */
  | { t: 'img'; id: number; fmt: ImgFmt; w: number; h: number; len: number; hash: string; url?: string }
  /** herdr image `id` now shows the pixels the page holds under page key `src` — no bytes */
  | { t: 'ref'; id: number; src: number }
  | {
      t: 'place'
      id: number
      pid: number
      col: number
      row: number
      cols: number
      rows: number
      z: number
      /** source crop [x,y,w,h]; 0 w/h means "to the edge" */
      crop: [number, number, number, number] | null
      /** pixel offset inside the first cell [X,Y] */
      off: [number, number]
    }
  /** `img` with a herdr id: that id is gone, its pixels stay on the page; with a page key:
   * the page drops those pixels */
  | { t: 'del'; scope: 'img'; id: number }
  | { t: 'del'; scope: 'placement'; id: number; pid: number }
  | { t: 'del'; scope: 'all' }
  | { t: 'reset' }

export type EntryType = 'file' | 'dir' | 'other' | 'denied'
export interface Entry {
  name: string
  type: EntryType
  size: number
  mtime: number
}
/** GET /files/list */
export interface Listing {
  path: string
  parent: string | null
  /** set when the request named a file: its name, in `path` (the file's folder) */
  select?: string
  entries: Entry[]
}
