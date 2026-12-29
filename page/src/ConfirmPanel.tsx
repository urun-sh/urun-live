"use client";

import { type ComponentProps, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { ConfirmCard, type WhenSeen } from "./ConfirmCard";

/** The panel's window is named this and the ask's id: the app shows it over the other apps (app/src/confirm-panel.ts). */
export const CONFIRM_WINDOW = "urun-live-confirm";
/** The app fires this in the panel's window each time a person can see it. */
export const SEEN_EVENT = "urun-live-seen";

/**
 * The confirm button in a window of its own, for the Mac app. The window stays hidden until this page gives it the
 * card's size; only the app knows whether it is then on screen and uncovered, so the card counts as shown when the
 * app says so, never by this page's frames. Without a window there is no button, and none is reported shown.
 */
export function ConfirmPanel(props: Omit<ComponentProps<typeof ConfirmCard>, "whenSeen">) {
  const [panel, setPanel] = useState<{ window: Window; styled: Promise<unknown> } | null>(null);

  useEffect(() => {
    // A name of its own, so that a panel still closing is not taken again.
    const opened = window.open("about:blank", `${CONFIRM_WINDOW}:${props.confirm.id}`);
    if (!opened) return;
    const styled = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((sheet) => {
      const link = opened.document.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      const { promise, resolve } = Promise.withResolvers<unknown>();
      link.onload = link.onerror = resolve;
      opened.document.head.append(link);
      return promise;
    });
    opened.document.title = "uRun Live";
    setPanel({ window: opened, styled: Promise.all(styled) });
    return () => opened.close();
    // Once for each button.
  }, []);

  useEffect(() => {
    if (!panel) return;
    let gone = false;
    void panel.styled.then(() => {
      const card = panel.window.document.querySelector<HTMLElement>(".oc-confirm");
      if (!gone && card) panel.window.resizeTo(panel.window.outerWidth, card.offsetHeight);
    });
    return () => {
      gone = true;
    };
  }, [panel]);

  const whenSeen = useCallback<WhenSeen>(
    (seen) => {
      panel?.window.addEventListener(SEEN_EVENT, seen);
      return () => panel?.window.removeEventListener(SEEN_EVENT, seen);
    },
    [panel],
  );

  if (!panel) return null;
  return createPortal(
    <main className="oc-room oc-confirm-panel">
      <ConfirmCard {...props} whenSeen={whenSeen} />
    </main>,
    panel.window.document.body,
  );
}
