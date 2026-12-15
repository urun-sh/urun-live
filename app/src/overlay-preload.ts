/** The overlay window's preload: `window.urunOverlay`, for overlay.html (overlay-view.ts). */
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";

import type { DesktopOverlay } from "../../page/src/desktop";
import { OVERLAY_DRAW_CHANNEL } from "./ipc";

export type OverlayApi = {
	/** Calls `listener` with each overlay to draw, in place of the one before. */
	onDraw(listener: (overlay: DesktopOverlay) => void): void;
};

const api: OverlayApi = {
	onDraw(listener) {
		ipcRenderer.on(OVERLAY_DRAW_CHANNEL, (_event: IpcRendererEvent, overlay: DesktopOverlay) => listener(overlay));
	},
};

contextBridge.exposeInMainWorld("urunOverlay", api);
