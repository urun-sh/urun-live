/**
 * The shared screen's mirror: a small window on top of other apps showing the bot's screen with
 * the agent's pointer and ⚡ marks on it (page/src/screenMirror.tsx renders it). It is for a screen
 * elsewhere, the bot's browser or the call's Xvfb desktop, so its marks are drawn on its picture,
 * never over this machine's apps. (This machine's own screen gets its marks on it: overlay.ts.)
 *
 * The page opens it as a popup named MIRROR_WINDOW while a screen is shared; this file lets that
 * one popup through, places it and shows it only while the call window is not in front (the stage
 * shows the same screen there). The caller can move, resize or close it; closed, it stays shut
 * until the next share.
 */
import { type BrowserWindow, type BrowserWindowConstructorOptions, screen } from "electron";

import { MIRROR_WINDOW } from "../../page/src/desktop";

/** Its size at first, the shape of the bot's screen, and its gap from the screen's corner. */
const WIDTH = 480;
const HEIGHT = 270;
const MARGIN = 24;

/** Whether the page's `window.open` is the mirror's. */
export function isMirror(url: string, frameName: string): boolean {
	return frameName === MIRROR_WINDOW && (url === "" || url === "about:blank");
}

/** The mirror's window, at the bottom right of the display the call window is on, hidden until placed. */
export function mirrorOptions(call: BrowserWindow): BrowserWindowConstructorOptions {
	const area = screen.getDisplayMatching(call.getBounds()).workArea;
	return {
		show: false,
		width: WIDTH,
		height: HEIGHT,
		useContentSize: true,
		x: area.x + area.width - WIDTH - MARGIN,
		y: area.y + area.height - HEIGHT - MARGIN,
		minWidth: 240,
		minHeight: 135,
		alwaysOnTop: true,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		backgroundColor: "#000000",
	};
}

/** Keeps `mirror` on top of other apps, shown while `call` is not in front and hidden while it is. */
export function attachMirror(call: BrowserWindow, mirror: BrowserWindow): void {
	mirror.removeMenu();
	mirror.setAlwaysOnTop(true, "floating");
	mirror.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
	// It only ever shows the page's own rendering: nothing in it opens or loads anything.
	mirror.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	mirror.webContents.on("will-navigate", (event) => event.preventDefault());
	const place = (): void => {
		if (mirror.isDestroyed()) return;
		const callInFront = call.isVisible() && !call.isMinimized() && call.isFocused();
		if (callInFront) mirror.hide();
		else if (!mirror.isVisible()) mirror.showInactive();
	};
	call.on("focus", place).on("blur", place).on("show", place).on("hide", place).on("minimize", place).on("restore", place);
	mirror.once("closed", () => {
		call
			.removeListener("focus", place)
			.removeListener("blur", place)
			.removeListener("show", place)
			.removeListener("hide", place)
			.removeListener("minimize", place)
			.removeListener("restore", place);
	});
	place();
}
