import { type CSSProperties, Fragment, type ReactNode } from "react";

import {
  arrowPath,
  BOX_H,
  BOX_W,
  captionAnchor,
  CIRCLE_D,
  CURSOR,
  freehandPath,
  type MarkStyle,
  SCREEN_H,
  SCREEN_W,
  type ScreenOverlay,
  TEXT_SIZE,
} from "./screenOverlay";

type Shape = { width: number; height: number };
/** The agent's pointer on the shared screen, 0-1 of its frame; `trail` is its last flight to a click. */
export type Pointer = { x: number; y: number; clicks: number; trail?: Trail };
export type Trail = { seq: number; fromX: number; fromY: number; x: number; y: number };

/**
 * The agent's marks, its trail to the next click and the browser's pointer over a shared screen fit
 * whole in a `container-type: size` box (the stage's, or the desktop app's mirror's): the layer is
 * the screen's letterboxed box. Nothing in it takes a tap (pointer-events: none): clicks reach the
 * screen under it.
 */
export function ScreenMarks(props: {
  /** The shared video's size, once it plays. */
  frame: Shape | null;
  cursor: Pointer | null;
  trail: Trail | undefined;
  marks: ScreenOverlay[];
  markStyle: MarkStyle;
}) {
  const { cursor, trail, marks, markStyle } = props;
  if (!cursor && !trail && marks.length === 0) return null;
  // Marks are in the frame's pixels: the video's own size once it plays.
  const frame = props.frame ?? { width: SCREEN_W, height: SCREEN_H };
  return (
    <div
      className="oc-screenmap"
      aria-hidden="true"
      style={
        {
          "--oc-sar": frame.width / frame.height,
          ...(markStyle.color ? { "--oc-mark": markStyle.color } : {}),
        } as CSSProperties
      }
    >
      {marks.length > 0 ? (
        <>
          <svg className="oc-overlays" viewBox={`0 0 ${frame.width} ${frame.height}`} preserveAspectRatio="none">
            {marks.map((mark) => (
              <OverlayMark key={mark.id} mark={mark} style={markStyle} />
            ))}
          </svg>
          {marks.map((mark) => (mark.text ? <MarkCaption key={mark.id} mark={mark} style={markStyle} frame={frame} /> : null))}
        </>
      ) : null}
      {trail ? (
        <Fragment key={`trail-${trail.seq}`}>
          <svg className="oc-trail" viewBox="0 0 1 1" preserveAspectRatio="none">
            <line x1={trail.fromX} y1={trail.fromY} x2={trail.x} y2={trail.y} pathLength={1} vectorEffect="non-scaling-stroke" />
          </svg>
          <span
            className="oc-trail-dot"
            style={
              {
                left: `${trail.x * 100}%`,
                top: `${trail.y * 100}%`,
                "--oc-dx": trail.fromX - trail.x,
                "--oc-dy": trail.fromY - trail.y,
              } as CSSProperties
            }
          />
          <span className="oc-aim" style={{ left: `${trail.x * 100}%`, top: `${trail.y * 100}%` }} />
        </Fragment>
      ) : null}
      {cursor ? (
        <span className="oc-cursor" style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}>
          {cursor.clicks > 0 ? <i key={cursor.clicks} /> : null}
          <svg viewBox="0 0 24 24">
            <path d={CURSOR} />
          </svg>
        </span>
      ) : null}
    </div>
  );
}

/** A mark's stroke is this wide at most, in screen pixels, whatever width the agent asks for. */
const MARK_STROKE_MAX = 4;
/** A caption pill's type at the agent's default size and the caller's M, in screen pixels; and its bounds. */
const PILL_PX = 12;
const PILL_MIN_PX = 11;
const PILL_MAX_PX = 22;

/** One mark's shape, in screen-frame pixels: circle centred on (x, y), arrow to (x + w, y + h), box from
 *  its top-left, freehand through its points; a text mark has no shape, only its caption. Thin, with a
 *  soft glow; ⚡'s own marks (not the agent's) fade their shape within 600 ms, and its circle is a target:
 *  a hairline ring inside corner brackets that close on it. The caller's colour, when they picked one,
 *  wins over the agent's. */
function OverlayMark({ mark, style }: { mark: ScreenOverlay; style: MarkStyle }) {
  const fleeting = mark.by !== "agent";
  const look: CSSProperties = {
    color: style.color ?? mark.color,
    strokeWidth: mark.width ? Math.min(mark.width, MARK_STROKE_MAX) : undefined,
  };
  let shape: ReactNode = null;
  switch (mark.shape) {
    case "circle": {
      const r = (mark.w ?? CIRCLE_D) / 2;
      shape = (
        <>
          <circle cx={mark.x} cy={mark.y} r={r} />
          {fleeting ? <path className="oc-brackets" d={bracketsPath(mark.x, mark.y, r)} /> : null}
        </>
      );
      break;
    }
    case "box":
      shape = <rect x={mark.x} y={mark.y} width={mark.w ?? BOX_W} height={mark.h ?? BOX_H} rx={8} />;
      break;
    case "freehand":
      shape = <path d={freehandPath(mark.points ?? [])} />;
      break;
    case "arrow": {
      const { x2, y2, head } = arrowPath(mark);
      shape = (
        <>
          <line x1={mark.x} y1={mark.y} x2={x2} y2={y2} />
          <polyline points={head} />
        </>
      );
      break;
    }
  }
  return (
    <g className="oc-mark" data-shape={mark.shape} data-fleeting={fleeting ? "true" : undefined} style={look}>
      {shape}
    </g>
  );
}

/** Four corner brackets round a circle of radius r at (x, y): the corners of the square it fits in, so
 *  they reach no lower than the circle and its caption keeps clear; each arm 40% of r long. */
function bracketsPath(x: number, y: number, r: number): string {
  const s = r;
  const a = r * 0.4;
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]
    .map(([dx, dy]) => {
      const cx = x + dx * s;
      const cy = y + dy * s;
      return `M${cx} ${cy - dy * a}L${cx} ${cy}L${cx - dx * a} ${cy}`;
    })
    .join("");
}

/** A mark's text: one short line in a small translucent pill beside its shape (never over it), or a
 *  text mark's at its point; sized by the agent's size and the caller's text scale. */
function MarkCaption({ mark, style, frame }: { mark: ScreenOverlay; style: MarkStyle; frame: Shape }) {
  const at = captionAnchor(mark, frame.height);
  const px = (PILL_PX * (mark.size ?? TEXT_SIZE) * style.textScale) / TEXT_SIZE;
  return (
    <span
      className="oc-pill"
      data-shape={mark.shape}
      data-place={at.place}
      style={
        {
          left: `${(at.x / frame.width) * 100}%`,
          top: `${(at.y / frame.height) * 100}%`,
          fontSize: `${Math.round(Math.min(PILL_MAX_PX, Math.max(PILL_MIN_PX, px)))}px`,
          ...((style.color ?? mark.color) ? { "--oc-mark": style.color ?? mark.color } : {}),
        } as CSSProperties
      }
    >
      {mark.text}
    </span>
  );
}
