/**
 * A desktop app's hold on the call page: urun-live's app (app/src/preload.ts) exposes one as
 * `window.urunDesktop`, and the standalone page hands it to CallRoom. Commands come from the app's
 * global shortcuts and its own windows, such as the "control computer" bar.
 */
export type DesktopCommand =
  /** Typed text for the agent, sent as the caller's chat: it goes into the call as their speech does. */
  { type: "say"; text: string };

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
