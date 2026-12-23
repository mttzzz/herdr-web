/*
 * What only the browser has: xterm.js and its addons, which index.html loads as classic
 * scripts, and the page's debug handles.
 */
import type { Terminal as XtermTerminal } from "@xterm/xterm";
import type { WebglAddon as XtermWebglAddon } from "@xterm/addon-webgl";

declare global {
  var Terminal: typeof XtermTerminal;
  var FitAddon: typeof import("@xterm/addon-fit");
  var WebglAddon: typeof import("@xterm/addon-webgl");
  var ClipboardAddon: typeof import("@xterm/addon-clipboard");
  var Unicode11Addon: typeof import("@xterm/addon-unicode11");
  var WebLinksAddon: typeof import("@xterm/addon-web-links");

  interface Window {
    __term?: XtermTerminal;
    __kittyView?: HerdrKittyView;
    __webgl?: XtermWebglAddon;
    __transport?: "ws" | "http";
  }
}
