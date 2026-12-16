import type { CSSProperties } from "react";

import type { ScreenOverlay } from "./callHost";

/** Fast mode's marks are in pixels of the bot's screen frame. */
export const SCREEN_W = 1920;
export const SCREEN_H = 1080;
/** An arrow's head, in screen-frame pixels. */
const ARROW_HEAD = 28;
/** The agent's pointer: an arrow whose tip is the box's top-left corner. */
const CURSOR = "M1 1v18l5-5 3.5 8 3-1.3-3.5-7.7H16z";

export type ScreenPointer = { x: number; y: number; clicks: number };

/**
 * The agent's pointer and ⚡ fast mode's marks over a shared screen fit whole in a `container-type:
 * size` box (the stage's, or the desktop app's mirror's): each layer is the screen's letterboxed box,
 * whose shape is `frame`'s. Neither ever takes a tap.
 */
export function ScreenMarks({ frame, pointer, marks }: { frame: { width: number; height: number } | null; pointer: ScreenPointer | null; marks: ScreenOverlay[] }) {
  const box = frame ? ({ "--oc-sar": frame.width / frame.height } as CSSProperties) : undefined;
  return (
    <>
      {pointer ? (
        <div className="oc-screenmap" aria-hidden="true" style={box}>
          <span className="oc-cursor" style={{ left: `${pointer.x * 100}%`, top: `${pointer.y * 100}%` }}>
            {pointer.clicks > 0 ? <i key={pointer.clicks} /> : null}
            <svg viewBox="0 0 24 24">
              <path d={CURSOR} />
            </svg>
          </span>
        </div>
      ) : null}
      {marks.length > 0 ? (
        <div className="oc-screenmap" aria-hidden="true" style={box}>
          <svg className="oc-overlays" viewBox={`0 0 ${SCREEN_W} ${SCREEN_H}`} preserveAspectRatio="none">
            {marks.map((mark) => (
              <OverlayMark key={mark.id} mark={mark} />
            ))}
          </svg>
        </div>
      ) : null}
    </>
  );
}

/** One fast-mode mark, in screen-frame pixels: circle centred on (x, y), arrow to (x + w, y + h),
 *  box from its top-left, text from its baseline's start. */
export function OverlayMark({ mark }: { mark: ScreenOverlay }) {
  const style = mark.color || mark.size ? { color: mark.color, fontSize: mark.size } : undefined;
  switch (mark.shape) {
    case "circle":
      return <circle style={style} cx={mark.x} cy={mark.y} r={(mark.w ?? 80) / 2} />;
    case "box":
      return <rect style={style} x={mark.x} y={mark.y} width={mark.w ?? 120} height={mark.h ?? 80} rx={8} />;
    case "text":
      return (
        <text style={style} x={mark.x} y={mark.y}>
          {mark.text}
        </text>
      );
    case "arrow": {
      const toX = mark.x + (mark.w ?? 0);
      const toY = mark.y + (mark.h ?? 0);
      const angle = Math.atan2(toY - mark.y, toX - mark.x);
      const head = (turn: number) =>
        `${toX - ARROW_HEAD * Math.cos(angle + turn)},${toY - ARROW_HEAD * Math.sin(angle + turn)}`;
      return (
        <g style={style}>
          <line x1={mark.x} y1={mark.y} x2={toX} y2={toY} />
          <polyline points={`${head(0.5)} ${toX},${toY} ${head(-0.5)}`} />
        </g>
      );
    }
  }
}
