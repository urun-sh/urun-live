/**
 * The overlay: a transparent window over the whole display the call window is on, always on top
 * and click-through, that draws what the call page draws over the shared screen: ⚡'s marks and
 * the agent's pointer (page/src/desktop.ts), scaled from the shared screen's frame to the display.
 * The shared screen is the bot's browser or the call's own desktop, not this one: the marks show
 * where they fall on that screen. It shows while there is something to draw and the call window is
 * not in front; in front, the page draws them on its stage.
 */
import * as path from "node:path";
import { BrowserWindow, type IpcMainEvent, ipcMain, screen } from "electron";

import type { DesktopOverlay } from "../../page/src/desktop";
import { OVERLAY_CHANNEL, OVERLAY_DRAW_CHANNEL } from "./ipc";

/** Creates the overlay, hidden, for the call window `call`; it goes when the call window does. */
export function createOverlay(call: BrowserWindow): void {
	const win = new BrowserWindow({
		title: "uRun Live overlay",
		show: false,
		frame: false,
		transparent: true,
		hasShadow: false,
		resizable: false,
		movable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		focusable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		...(process.platform === "darwin" ? { type: "panel" } : {}),
		webPreferences: {
			preload: path.join(__dirname, "overlay-preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			backgroundThrottling: false,
		},
	});
	win.setIgnoreMouseEvents(true);
	// Above full-screen apps and the menu bar, on every desktop.
	win.setAlwaysOnTop(true, "screen-saver");
	win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.on("will-navigate", event => event.preventDefault());
	void win.loadFile(path.join(__dirname, "overlay.html"));

	let last: DesktopOverlay = { marks: [], pointer: null };
	const update = () => {
		if (win.isDestroyed() || call.isDestroyed()) return;
		const drawing = last.marks.length > 0 || last.pointer !== null;
		const callInFront = call.isVisible() && !call.isMinimized() && call.isFocused();
		if (!drawing || callInFront) return win.hide();
		if (win.isVisible()) return;
		win.setBounds(screen.getDisplayMatching(call.getBounds()).bounds);
		win.showInactive();
	};
	const draw = (event: IpcMainEvent, overlay: DesktopOverlay) => {
		if (event.sender !== call.webContents || !Array.isArray(overlay?.marks)) return;
		last = overlay;
		win.webContents.send(OVERLAY_DRAW_CHANNEL, overlay);
		update();
	};
	ipcMain.on(OVERLAY_CHANNEL, draw);
	// A reload starts the overlay's page empty.
	win.webContents.on("did-finish-load", () => win.webContents.send(OVERLAY_DRAW_CHANNEL, last));
	call.on("focus", update).on("blur", update).on("show", update).on("hide", update).on("minimize", update).on("restore", update);
	call.on("closed", () => {
		ipcMain.removeListener(OVERLAY_CHANNEL, draw);
		win.destroy();
	});
}
