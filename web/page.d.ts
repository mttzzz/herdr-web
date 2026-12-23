/*
 * What only the browser has: xterm.js and its addons, which index.html loads as classic
 * scripts, and the page's debug handles.
 */
import type * as XtermClipboard from '@xterm/addon-clipboard'
import type * as XtermFit from '@xterm/addon-fit'
import type * as XtermUnicode11 from '@xterm/addon-unicode11'
import type * as XtermWebLinks from '@xterm/addon-web-links'
import type * as XtermWebgl from '@xterm/addon-webgl'
import type { Terminal as XtermTerminal } from '@xterm/xterm'

declare module '@xterm/xterm' {
  interface Terminal {
    /** private: the only place the size of a cell in css pixels is kept */
    _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } }
  }
}

declare global {
  var Terminal: typeof XtermTerminal
  var FitAddon: typeof XtermFit
  var WebglAddon: typeof XtermWebgl
  var ClipboardAddon: typeof XtermClipboard
  var Unicode11Addon: typeof XtermUnicode11
  var WebLinksAddon: typeof XtermWebLinks

  interface Window {
    __term?: XtermTerminal
    __kittyView?: HerdrKittyView
    __webgl?: XtermWebgl.WebglAddon
    __transport?: 'ws' | 'http'
  }
}
