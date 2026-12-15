/** IPC channels between the main process and the app's preloads (preload.ts, bar-preload.ts, overlay-preload.ts). */

/** Main → call page: a DesktopCommand (page/src/desktop.ts). */
export const COMMAND_CHANNEL = "urun:command";
/** Bar → main, invoked with the typed text; answers why it could not go, or null when it went. */
export const BAR_SUBMIT_CHANNEL = "urun-bar:submit";
/** Bar → main: hide the bar. */
export const BAR_CLOSE_CHANNEL = "urun-bar:close";
/** Main → bar: it was just shown. */
export const BAR_SHOWN_CHANNEL = "urun-bar:shown";
/** Call page → main: a DesktopOverlay (page/src/desktop.ts), what the page draws over the shared screen. */
export const OVERLAY_CHANNEL = "urun:overlay";
/** Main → overlay window: the DesktopOverlay to draw. */
export const OVERLAY_DRAW_CHANNEL = "urun-overlay:draw";
