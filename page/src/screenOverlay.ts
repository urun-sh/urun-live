/**
 * The agent's marks on the shared screen (browser or computer), as the call page draws them over
 * the stage: circles, arrows, boxes, freehand strokes and text, each with an optional caption.
 * Points are pixels of the shared screen's frame, the frame the caller's video shows; the page
 * draws them in an SVG whose viewBox is that frame, laid over the video's letterboxed box, so a
 * mark scales and moves with the video. No imports: other renderers can bundle this file.
 */
/** The frame marks are in until the video says its own size. */
export const SCREEN_W = 1920;
export const SCREEN_H = 1080;
/** A box's size, and a circle's diameter (`w`), when the bot gives none. */
export const BOX_W = 120;
export const BOX_H = 80;
export const CIRCLE_D = 80;
/** Text and captions, in frame pixels, before the caller's text size. */
export const TEXT_SIZE = 44;
/** An arrow's head, in screen-frame pixels. */
const ARROW_HEAD = 28;
/** The agent's pointer, in a 24x24 box: an arrow whose tip is the box's top-left corner. */
export const CURSOR = "M1 1v18l5-5 3.5 8 3-1.3-3.5-7.7H16z";
/** A freehand stroke keeps at most this many points. */
export const MAX_POINTS = 512;

/** "checklist" is ⚡'s `mark list`: no shape, only its ☐/☑ lines (`text`) in a pill whose top left is (x, y). */
export type MarkShape = "circle" | "arrow" | "box" | "text" | "freehand" | "checklist";
export const MARK_SHAPES: readonly MarkShape[] = ["circle", "arrow", "box", "text", "freehand", "checklist"];

/** A mark on the shared screen; points are pixels of its frame. */
export type ScreenOverlay = {
  id: string;
  shape: MarkShape;
  x: number;
  y: number;
  w?: number;
  h?: number;
  /** A text mark's words, or another shape's caption. */
  text?: string;
  /** Freehand: the stroke's points, [x, y] pairs in frame pixels (x, y is the first). */
  points?: [number, number][];
  color?: string;
  /** Text size in frame pixels (the bot's `style.size`). */
  size?: number;
  /** Stroke width in frame pixels (the bot's `style.width`). */
  width?: number;
  /** Seconds the mark stays; it stays until cleared without one. */
  duration?: number;
  /** "agent" for the coding agent's marks, which stay when ⚡ goes off; ⚡'s own marks have none. */
  by?: "agent";
};

/** An arrow mark's shaft, from (x, y) by (w, h), and its head as SVG polyline points. */
export function arrowPath(mark: ScreenOverlay): { x2: number; y2: number; head: string } {
  const x2 = mark.x + (mark.w ?? 0);
  const y2 = mark.y + (mark.h ?? 0);
  const angle = Math.atan2(y2 - mark.y, x2 - mark.x);
  const barb = (turn: number) => `${x2 - ARROW_HEAD * Math.cos(angle + turn)},${y2 - ARROW_HEAD * Math.sin(angle + turn)}`;
  return { x2, y2, head: `${barb(0.5)} ${x2},${y2} ${barb(-0.5)}` };
}

/** A caption goes over its shape instead when less than this share of the frame is left under it. */
const CAPTION_ROOM = 0.08;

/**
 * Where a mark's caption pill goes, in frame pixels: centred under its shape's bottom edge, or over its
 * top edge when the frame has too little room under it (an arrow's behind its tail, away from where it
 * points); a text mark's from its point. The page sets the pill off the edge by a few screen pixels.
 */
export function captionAnchor(mark: ScreenOverlay, frameHeight: number): { x: number; y: number; place: "below" | "above" | "at" | "list" } {
  if (mark.shape === "text") return { x: mark.x, y: mark.y, place: "at" };
  if (mark.shape === "checklist") return { x: mark.x, y: mark.y, place: "list" };
  if (mark.shape === "arrow") return { x: mark.x, y: mark.y, place: (mark.h ?? 0) > 0 ? "above" : "below" };
  let x: number;
  let top: number;
  let bottom: number;
  if (mark.shape === "circle") {
    const r = (mark.w ?? CIRCLE_D) / 2;
    [x, top, bottom] = [mark.x, mark.y - r, mark.y + r];
  } else if (mark.shape === "box") {
    [x, top, bottom] = [mark.x + (mark.w ?? BOX_W) / 2, mark.y, mark.y + (mark.h ?? BOX_H)];
  } else {
    const points = mark.points ?? [[mark.x, mark.y]];
    const xs = points.map(([px]) => px);
    const ys = points.map(([, py]) => py);
    [x, top, bottom] = [(Math.min(...xs) + Math.max(...xs)) / 2, Math.min(...ys), Math.max(...ys)];
  }
  return bottom + frameHeight * CAPTION_ROOM <= frameHeight ? { x, y: bottom, place: "below" } : { x, y: top, place: "above" };
}

/** A freehand stroke as an SVG path. */
export function freehandPath(points: readonly (readonly [number, number])[]): string {
  return points.map(([x, y], at) => `${at ? "L" : "M"}${x} ${y}`).join(" ");
}

/** The caller's own look for marks: a colour over the agent's, and a text scale. Kept per caller. */
export type MarkStyle = { color: string | null; textScale: number };
export const DEFAULT_MARK_STYLE: MarkStyle = { color: null, textScale: 1 };
/** Pale, cool tints (Tailwind cyan-200, violet-300, rose-300, slate-300) that glow on dark glass: no
 *  saturated primaries. */
export const MARK_COLORS = [
  { label: "Ice", value: "#a5f3fc" },
  { label: "Lilac", value: "#c4b5fd" },
  { label: "Rose", value: "#fda4af" },
  { label: "Silver", value: "#cbd5e1" },
  { label: "White", value: "#ffffff" },
] as const;
export const TEXT_SCALES = [
  { label: "S", scale: 0.75 },
  { label: "M", scale: 1 },
  { label: "L", scale: 1.5 },
] as const;
export const MARK_STYLE_KEY = "urun-live:mark-style";

/** The caller's saved mark style, or the default when none is saved or it does not parse. */
export function loadMarkStyle(storage: Pick<Storage, "getItem"> | undefined): MarkStyle {
  try {
    const saved = JSON.parse(storage?.getItem(MARK_STYLE_KEY) ?? "null") as Partial<MarkStyle> | null;
    if (!saved || typeof saved !== "object") return DEFAULT_MARK_STYLE;
    const color = typeof saved.color === "string" && /^#[0-9a-f]{6}$/i.test(saved.color) ? saved.color : null;
    const textScale = TEXT_SCALES.some(({ scale }) => scale === saved.textScale) ? (saved.textScale as number) : 1;
    return { color, textScale };
  } catch {
    return DEFAULT_MARK_STYLE;
  }
}
