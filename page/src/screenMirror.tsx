import { useEffect } from "react";
import { createPortal } from "react-dom";

import type { ScreenOverlay } from "./callHost";
import { MIRROR_WINDOW } from "./desktop";
import { usePopup } from "./popup";
import { ScreenMarks, type ScreenPointer } from "./screenMarks";

/**
 * The desktop app's mirror of the shared screen: the bot's screen with the agent's pointer and ⚡
 * marks on it, in a small window the app keeps on top of other apps while the call window is not
 * in front (app/src/mirror.ts). The screen is the bot's browser or the call's Xvfb desktop, not
 * the caller's, so its marks land on what they point at only over its picture. (The caller's own
 * screen gets its marks on the screen itself: screenOverlay.tsx.)
 *
 * The page opens the window as a same-origin popup named MIRROR_WINDOW and renders into it, so the
 * stream plays there as it does on the stage. It closes with this component; `onClose` says the
 * caller closed it.
 */
export function ScreenMirror(props: {
  title: string;
  stream: MediaStream;
  frame: { width: number; height: number } | null;
  pointer: ScreenPointer | null;
  marks: ScreenOverlay[];
  onClose: () => void;
}) {
  const body = usePopup(MIRROR_WINDOW, "oc-room oc-mirror", props.onClose);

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
      <ScreenMarks frame={props.frame} pointer={props.pointer} marks={props.marks} />
    </div>,
    body,
  );
}
