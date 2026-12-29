/**
 * A desktop app's hold on the call page: urun-live's app (app/src/preload.ts) exposes one as
 * `window.urunDesktop`, and the standalone page hands it to CallRoom. Commands come from the app's
 * global shortcuts and its own windows, such as the "control computer" bar. With a bridge, the page
 * also opens popups the app lets through by their names: the shared screen's mirror
 * (screenMirror.tsx), or the marks' overlay on the caller's own screen (screenOverlayWindow.tsx).
 */

/** The mirror popup's window name. */
export const MIRROR_WINDOW = "urun-live-mirror";
/** The own-screen overlay popup's window name. */
export const OVERLAY_WINDOW = "urun-live-overlay";

export type DesktopCommand =
  /** Typed text for the agent, sent as the caller's chat: it goes into the call as their speech does. */
  | { type: "say"; text: string }
  /**
   * The caller's mic: `toggle` mutes or unmutes it; `hold` unmutes a muted mic for push to talk, and
   * `release` mutes it again, only if `hold` unmuted it.
   */
  | { type: "mic"; action: "toggle" | "hold" | "release" }
  /** Fast mode (⚡) on when it is off, off when it is on; nothing for a bot without it. */
  | { type: "fast" };

export type DesktopBridge = {
  /** Calls `listener` with each command from the app; returns the function that stops it. */
  onCommand(listener: (command: DesktopCommand) => void): () => void;
};

declare global {
  interface Window {
    /** Set by the desktop app's preload; absent in a browser. */
    urunDesktop?: DesktopBridge;
  }
}
