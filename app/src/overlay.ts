/**
 * ⚡ marks on this machine's own screen, while the computer share shows it (the omp this app starts
 * drives this screen: URUN_LIVE_OWN_SCREEN in omp.ts). A picture of the screen beside the screen
 * would point the marks at a copy, so they go on the screen itself: the page renders them
 * (page/src/screenOverlayWindow.tsx) into a popup named OVERLAY_WINDOW while there are any, and this file
 * lets that one popup through as a transparent window over the whole captured screen at its true
 * coordinates, on top of every app and taking no input: the caller's clicks reach their apps.
 *
 * The share captures the main display on macOS (avfoundation's screen 0), and every display on
 * Linux (the X root window) and Windows (gdigrab's desktop). Content protection keeps the marks
 * out of the capture on macOS and Windows; an X11 capture shows them too.
 */
import { type BrowserWindow, type BrowserWindowConstructorOptions, type Rectangle, screen } from "electron";

import { OVERLAY_WINDOW } from "../../page/src/desktop";

/** Whether the page's `window.open` is the overlay's. */
export function isOverlay(url: string, frameName: string): boolean {
	return frameName === OVERLAY_WINDOW && (url === "" || url === "about:blank");
}

/** The overlay's window: the captured area, see-through and frameless, hidden until attached. */
export function overlayOptions(): BrowserWindowConstructorOptions {
	const displays = screen.getAllDisplays().map((display) => display.bounds);
	const left = Math.min(...displays.map((bounds) => bounds.x));
	const top = Math.min(...displays.map((bounds) => bounds.y));
	const area: Rectangle =
		process.platform === "darwin"
			? screen.getPrimaryDisplay().bounds
			: {
					x: left,
					y: top,
					width: Math.max(...displays.map((bounds) => bounds.x + bounds.width)) - left,
					height: Math.max(...displays.map((bounds) => bounds.y + bounds.height)) - top,
				};
	return {
		...area,
		show: false,
		frame: false,
		transparent: true,
		backgroundColor: "#00000000",
		hasShadow: false,
		focusable: false,
		resizable: false,
		movable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		enableLargerThanScreen: true,
	};
}

/** Shows `overlay` over every app without taking focus or a click, kept out of screen captures where the OS can. */
export function attachOverlay(overlay: BrowserWindow): void {
	overlay.removeMenu();
	// On Linux X11 this needs Electron 44.5 or later (electron/electron#52456).
	overlay.setIgnoreMouseEvents(true);
	overlay.setAlwaysOnTop(true, "screen-saver");
	overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
	overlay.setContentProtection(true);
	// It only ever shows the page's own rendering: nothing in it opens or loads anything.
	overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	overlay.webContents.on("will-navigate", (event) => event.preventDefault());
	overlay.showInactive();
}
