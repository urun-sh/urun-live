/**
 * The "control computer" bar: a floating text field over every app, opened by a global shortcut,
 * whose text goes to the agent as if the caller had said it (the call page sends it as their chat;
 * see page/src/desktop.ts and src/page-host.ts). It hides when it sends, on Esc, and when it loses focus.
 */
import * as path from "node:path";
import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, screen } from "electron";

import { BAR_CLOSE_CHANNEL, BAR_SHOWN_CHANNEL, BAR_SUBMIT_CHANNEL } from "./ipc";

const WIDTH = 680;
const HEIGHT = 76;
/** The page's chat limit (CHAT_MAX_CHARS in page/src/callHost.ts). */
const TEXT_MAX_CHARS = 4000;

export interface Bar {
	/** Shows the bar on the display under the pointer, or hides it when it is up and focused. */
	toggle(): void;
}

/** Creates the bar, hidden. `submit(text)` answers why the text could not go, or null when it went. */
export function createBar(submit: (text: string) => string | null): Bar {
	const win = new BrowserWindow({
		title: "Control computer",
		width: WIDTH,
		height: HEIGHT,
		show: false,
		frame: false,
		transparent: true,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		// A macOS panel floats over other apps' full-screen spaces without taking over the app's activation.
		...(process.platform === "darwin" ? { type: "panel" } : {}),
		webPreferences: { preload: path.join(__dirname, "bar-preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
	});
	win.setAlwaysOnTop(true, "floating");
	win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.on("will-navigate", event => event.preventDefault());
	win.on("blur", () => win.hide());
	void win.loadFile(path.join(__dirname, "bar.html"));

	const fromBar = (event: IpcMainEvent | IpcMainInvokeEvent) => event.sender === win.webContents;
	ipcMain.handle(BAR_SUBMIT_CHANNEL, (event, text: unknown) => {
		if (!fromBar(event) || typeof text !== "string") return "Not sent.";
		const trimmed = text.trim().slice(0, TEXT_MAX_CHARS);
		if (!trimmed) return null;
		const problem = submit(trimmed);
		if (!problem) win.hide();
		return problem;
	});
	ipcMain.on(BAR_CLOSE_CHANNEL, event => {
		if (fromBar(event)) win.hide();
	});

	const show = () => {
		const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
		win.setBounds({ x: Math.round(x + (width - WIDTH) / 2), y: Math.round(y + height * 0.28), width: WIDTH, height: HEIGHT });
		win.show();
		win.focus();
		win.webContents.send(BAR_SHOWN_CHANNEL);
	};
	return {
		toggle: () => (win.isVisible() && win.isFocused() ? win.hide() : show()),
	};
}
