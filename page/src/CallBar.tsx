"use client";

import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";

/** The bar's window, by name: the app allows this one and shows it while the call page is behind other apps (app/src/main.ts). */
export const BAR_WINDOW = "urun-live-bar";

/**
 * The call over the app being worked in: what the bot is doing or asking, Mute, Stop while it works, and Hang up. A
 * window of its own, drawn by this page, for as long as it is mounted.
 */
export function CallBar(props: {
  text: string;
  working: boolean;
  muted: boolean;
  onMute: () => void;
  onStop: () => void;
  onHangUp: () => void;
}): ReactNode {
  const [bar, setBar] = useState<Window | null>(null);
  useEffect(() => {
    const opened = window.open("about:blank", BAR_WINDOW);
    if (!opened) return;
    for (const sheet of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
      const link = opened.document.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      opened.document.head.append(link);
    }
    opened.document.title = "uRun Live";
    setBar(opened);
    return () => opened.close();
  }, []);
  if (!bar) return null;
  return createPortal(
    <main className="oc-room oc-bar" data-working={props.working}>
      <i aria-hidden="true" />
      <p role="status">{props.text}</p>
      <button type="button" onClick={props.onMute}>
        {props.muted ? "Unmute" : "Mute"}
      </button>
      {props.working ? (
        <button type="button" className="oc-bar-stop" onClick={props.onStop}>
          Stop
        </button>
      ) : null}
      <button type="button" className="oc-bar-hangup" onClick={props.onHangUp}>
        Hang up
      </button>
    </main>,
    bar.document.body,
  );
}
