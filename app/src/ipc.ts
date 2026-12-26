/** IPC channels between the main process and the app's preloads (preload.ts, bar-preload.ts). */

/** Main → call page: a DesktopCommand (page/src/desktop.ts). */
export const COMMAND_CHANNEL = "urun:command";
/** Bar → main, invoked with the typed text; answers why it could not go, or null when it went. */
export const BAR_SUBMIT_CHANNEL = "urun-bar:submit";
/** Bar → main: hide the bar. */
export const BAR_CLOSE_CHANNEL = "urun-bar:close";
/** Main → bar: it was just shown. */
export const BAR_SHOWN_CHANNEL = "urun-bar:shown";
