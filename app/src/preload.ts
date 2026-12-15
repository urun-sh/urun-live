/**
 * The call page's preload: `window.urunDesktop` (page/src/desktop.ts), the app's commands for the
 * page and the way back for what it draws over the shared screen. It is all the page gets from the app.
 */
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";

import type { DesktopBridge, DesktopCommand } from "../../page/src/desktop";
import { COMMAND_CHANNEL, OVERLAY_CHANNEL } from "./ipc";

const bridge: DesktopBridge = {
	onCommand(listener) {
		const forward = (_event: IpcRendererEvent, command: DesktopCommand) => listener(command);
		ipcRenderer.on(COMMAND_CHANNEL, forward);
		return () => {
			ipcRenderer.removeListener(COMMAND_CHANNEL, forward);
		};
	},
	showOverlay(overlay) {
		ipcRenderer.send(OVERLAY_CHANNEL, overlay);
	},
};

contextBridge.exposeInMainWorld("urunDesktop", bridge);
