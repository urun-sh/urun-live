import { createPortal } from "react-dom";

import type { ScreenOverlay } from "./callHost";
import { OVERLAY_WINDOW } from "./desktop";
import { usePopup } from "./popup";
import { OverlayMark, SCREEN_H, SCREEN_W } from "./screenMarks";

/**
 * ⚡ marks on the caller's own screen, when the computer share shows the screen the desktop app
 * runs on: there they belong on the screen itself, not on a picture of it. The page opens a
 * same-origin popup named OVERLAY_WINDOW; the app makes it a transparent, click-through window
 * over the whole captured screen, above every app (app/src/overlay.ts). The real pointer moves
 * there, so it draws marks only.
 *
 * `own` is the screen's size as the bot grabs it, letterboxed into the marks' SCREEN_W x SCREEN_H
 * frame; the window is the screen, so the view box is the screen's box inside that frame.
 */
export function ScreenOverlayWindow({ own, marks }: { own: { width: number; height: number }; marks: ScreenOverlay[] }) {
  const body = usePopup(OVERLAY_WINDOW, "oc-room oc-overlay");
  if (!body) return null;
  const scale = Math.min(SCREEN_W / own.width, SCREEN_H / own.height);
  const width = own.width * scale;
  const height = own.height * scale;
  return createPortal(
    <svg
      className="oc-overlays"
      viewBox={`${(SCREEN_W - width) / 2} ${(SCREEN_H - height) / 2} ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {marks.map((mark) => (
        <OverlayMark key={mark.id} mark={mark} />
      ))}
    </svg>,
    body,
  );
}
