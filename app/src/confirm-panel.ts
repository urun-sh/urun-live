/**
 * The call page's confirm button (page/src/ConfirmPanel.tsx) in a panel over every app and space, which never takes
 * the keyboard. The panel stays hidden until the page gives it the card's size, which says the card is drawn. From
 * then on the page is told each time a person can see it: macOS reports the window uncovered (`show`; behind other
 * windows, on a display that is off or under the lock screen it is `hide`) and the screen is not locked.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, PowerMonitor, Rectangle } from "electron";

/** The panel's window is named this and the ask's id (page/src/ConfirmPanel.tsx). */
export const CONFIRM_WINDOW = "urun-live-confirm";
const PANEL = { width: 440, height: 520, margin: 16 };
/** Two frames on, what is on screen has the card in it. */
const SEEN = `requestAnimationFrame(() => requestAnimationFrame(() => dispatchEvent(new Event("urun-live-seen"))))`;

export function isConfirmWindow(name: string): boolean {
	return name.startsWith(`${CONFIRM_WINDOW}:`);
}

/** The panel's window on the display with work area `work`: top right, where macOS puts what asks for a look. */
export function confirmOptions(work: Rectangle): BrowserWindowConstructorOptions {
	return {
		type: "panel",
		x: work.x + work.width - PANEL.width - PANEL.margin,
		y: work.y + PANEL.margin,
		width: PANEL.width,
		// The most it may grow to; the page asks for the card's own height.
		height: Math.min(PANEL.height, work.height - 2 * PANEL.margin),
		show: false,
		frame: false,
		resizable: false,
		minimizable: false,
		focusable: false,
		acceptFirstMouse: true,
		alwaysOnTop: true,
		fullscreenable: false,
	};
}

/** Runs the panel the call window `call` opened, until it closes. */
export function runConfirmPanel(panel: BrowserWindow, call: BrowserWindow, power: Pick<PowerMonitor, "getSystemIdleState" | "on" | "off">): void {
	// Above the call's bar, which floats too.
	panel.setAlwaysOnTop(true, "modal-panel");
	panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
	const tallest = panel.getBounds().height;
	let uncovered = false;
	const tell = () => {
		if (!uncovered || power.getSystemIdleState(1) === "locked") return;
		// It may close under the script.
		panel.webContents.executeJavaScript(SEEN).catch(() => {});
	};
	panel.on("show", () => {
		uncovered = true;
		tell();
	});
	panel.on("hide", () => {
		uncovered = false;
	});
	panel.webContents.on("content-bounds-updated", (event, wanted) => {
		event.preventDefault();
		const { x, y, width } = panel.getBounds();
		// The page counts in its own pixels, which the app's zoom scales.
		const height = Math.min(tallest, Math.ceil(wanted.height * panel.webContents.getZoomFactor()));
		panel.setBounds({ x, y, width, height });
		panel.showInactive();
	});
	// A page that went away takes its button with it.
	const close = () => panel.destroy();
	call.on("closed", close);
	call.webContents.on("did-navigate", close);
	power.on("unlock-screen", tell);
	panel.on("closed", () => {
		call.off("closed", close);
		if (!call.isDestroyed()) call.webContents.off("did-navigate", close);
		power.off("unlock-screen", tell);
	});
}
