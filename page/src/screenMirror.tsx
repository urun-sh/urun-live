import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { MIRROR_WINDOW } from "./desktop";
import { type Pointer, ScreenMarks, type Trail } from "./screenMarks";
import type { MarkStyle, ScreenOverlay } from "./screenOverlay";

/**
 * The desktop app's mirror of the shared screen: the bot's screen with the agent's pointer and ⚡
 * marks on it, in a small window the app keeps on top of other apps while the call window is not
 * in front (app/src/mirror.ts). The screen is the one the page shares, the bot's browser or the
 * call's own desktop, so its marks land on what they point at only over its picture.
 *
 * The page opens the window as a same-origin popup named MIRROR_WINDOW and renders into it, so the
 * stream plays there as it does on the stage. It closes with this component; `onClose` says the
 * caller closed it.
 */
export function ScreenMirror(props: {
  title: string;
  stream: MediaStream;
  frame: { width: number; height: number } | null;
  cursor: Pointer | null;
  trail: Trail | undefined;
  marks: ScreenOverlay[];
  markStyle: MarkStyle;
  onClose: () => void;
}) {
  const [body, setBody] = useState<HTMLElement | null>(null);
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;

  useEffect(() => {
    const mirror = window.open("", MIRROR_WINDOW, "popup");
    if (!mirror) return;
    const doc = mirror.document;
    // The page's styles, by absolute address: the popup's own is about:blank.
    for (const style of document.querySelectorAll('link[rel="stylesheet"], style')) {
      const copy = style.cloneNode(true) as Element;
      if (style instanceof HTMLLinkElement) copy.setAttribute("href", style.href);
      doc.head.append(copy);
    }
    doc.body.className = "oc-room oc-mirror";
    setBody(doc.body);
    let closing = false;
    const closed = () => {
      if (!closing) onClose.current();
    };
    mirror.addEventListener("pagehide", closed);
    return () => {
      closing = true;
      mirror.removeEventListener("pagehide", closed);
      mirror.close();
      setBody(null);
    };
  }, []);

  useEffect(() => {
    if (body) body.ownerDocument.title = props.title;
  }, [body, props.title]);

  if (!body) return null;
  return createPortal(
    <div className="oc-zoom">
      <video
        className="oc-screen"
        ref={(video) => {
          if (video && video.srcObject !== props.stream) video.srcObject = props.stream;
        }}
        autoPlay
        muted
        playsInline
        aria-label={props.title}
      />
      <ScreenMarks frame={props.frame} cursor={props.cursor} trail={props.trail} marks={props.marks} markStyle={props.markStyle} />
    </div>,
    body,
  );
}
