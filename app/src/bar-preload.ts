/** The "control computer" bar's preload: `window.urunBar`, for bar.html. */
import { contextBridge, ipcRenderer } from "electron";

import { BAR_CLOSE_CHANNEL, BAR_SHOWN_CHANNEL, BAR_SUBMIT_CHANNEL } from "./ipc";

contextBridge.exposeInMainWorld("urunBar", {
	/** Sends the text to the agent; resolves to why it could not go, or null when it went. */
	submit: (text: string): Promise<string | null> => ipcRenderer.invoke(BAR_SUBMIT_CHANNEL, text),
	close: (): void => ipcRenderer.send(BAR_CLOSE_CHANNEL),
	onShown(listener: () => void): void {
		ipcRenderer.on(BAR_SHOWN_CHANNEL, () => listener());
	},
});
