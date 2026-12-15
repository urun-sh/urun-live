/**
 * A desktop app's hold on the call page: urun-live's app (app/src/preload.ts) exposes one as
 * `window.urunDesktop`, and the standalone page hands it to CallRoom. Commands come from the app's
 * global shortcuts and its own windows, such as the "control computer" bar; the page hands back
 * what it draws over the shared screen, for the app's overlay window.
 */
import type { ScreenOverlay } from "./screenOverlay";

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

/** What the page draws over the shared screen, as it draws it. */
export type DesktopOverlay = {
  /** ⚡'s marks, in pixels of the 1920x1080 screen frame; none while ⚡ is off. */
  marks: ScreenOverlay[];
  /** The agent's pointer on the shared browser, in fractions of its width and height; null when none shows. */
  pointer: { x: number; y: number; clicks: number } | null;
};

export type DesktopBridge = {
  /** Calls `listener` with each command from the app; returns the function that stops it. */
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  /** Hands the app what the page draws over the shared screen, each time it changes. */
  showOverlay(overlay: DesktopOverlay): void;
};

declare global {
  interface Window {
    /** Set by the desktop app's preload; absent in a browser. */
    urunDesktop?: DesktopBridge;
  }
}
