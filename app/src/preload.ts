/**
 * The call page's preload: `window.urunDesktop` (page/src/desktop.ts), the app's commands for the
 * page. It is all the page gets from the app.
 */
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";

import type { DesktopBridge, DesktopCommand } from "../../page/src/desktop";
import { COMMAND_CHANNEL } from "./ipc";

const bridge: DesktopBridge = {
	onCommand(listener) {
		const forward = (_event: IpcRendererEvent, command: DesktopCommand) => listener(command);
		ipcRenderer.on(COMMAND_CHANNEL, forward);
		return () => {
			ipcRenderer.removeListener(COMMAND_CHANNEL, forward);
		};
	},
};

contextBridge.exposeInMainWorld("urunDesktop", bridge);
