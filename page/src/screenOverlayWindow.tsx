import { createPortal } from "react-dom";

import { OVERLAY_WINDOW } from "./desktop";
import { usePopup } from "./popup";
import { ScreenMarks } from "./screenMarks";
import { type MarkStyle, SCREEN_H, SCREEN_W, type ScreenOverlay } from "./screenOverlay";

/**
 * ⚡ marks on the caller's own screen, when the computer share shows the screen the desktop app
 * runs on: there they belong on the screen itself, not on a picture of it. The page opens a
 * same-origin popup named OVERLAY_WINDOW; the app makes it a transparent, click-through window
 * over the whole captured screen, above every app (app/src/overlay.ts). The real pointer moves
 * there, so it draws marks only.
 *
 * `own` is the screen's size as the bot grabs it, letterboxed into the marks' SCREEN_W x SCREEN_H
 * frame. The window is the screen, so the frame is laid larger than the window: the screen's box
 * inside the frame covers it exactly, and the bars fall outside.
 */
export function ScreenOverlayWindow({ own, marks, markStyle }: { own: { width: number; height: number }; marks: ScreenOverlay[]; markStyle: MarkStyle }) {
  const body = usePopup(OVERLAY_WINDOW, "oc-room oc-overlay");
  if (!body) return null;
  const scale = Math.min(SCREEN_W / own.width, SCREEN_H / own.height);
  const width = own.width * scale;
  const height = own.height * scale;
  const percent = (value: number, of: number) => `${(value / of) * 100}%`;
  return createPortal(
    <div
      className="oc-ownframe"
      style={{
        left: percent((width - SCREEN_W) / 2, width),
        top: percent((height - SCREEN_H) / 2, height),
        width: percent(SCREEN_W, width),
        height: percent(SCREEN_H, height),
      }}
    >
      <ScreenMarks frame={{ width: SCREEN_W, height: SCREEN_H }} cursor={null} trail={undefined} marks={marks} markStyle={markStyle} />
    </div>,
    body,
  );
}
