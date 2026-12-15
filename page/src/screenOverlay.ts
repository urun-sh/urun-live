/**
 * ⚡ fast mode's marks on the shared screen, as the call page draws them over the stage and the
 * desktop app draws them in its overlay window (app/src/overlay-view.ts). No imports: the app
 * bundles this file too.
 */

/** Marks are in pixels of the bot's screen frame. */
export const SCREEN_W = 1920;
export const SCREEN_H = 1080;
/** A box's size, and a circle's diameter (`w`), when the bot gives none. */
export const BOX_W = 120;
export const BOX_H = 80;
export const CIRCLE_D = 80;
/** An arrow's head, in screen-frame pixels. */
const ARROW_HEAD = 28;
/** The agent's pointer, in a 24x24 box: an arrow whose tip is the box's top-left corner. */
export const CURSOR = "M1 1v18l5-5 3.5 8 3-1.3-3.5-7.7H16z";

/** A mark fast mode draws on the shared screen; points are pixels of its 1920x1080 frame. */
export type ScreenOverlay = {
  id: string;
  shape: "circle" | "arrow" | "box" | "text";
  x: number;
  y: number;
  w?: number;
  h?: number;
  text?: string;
  color?: string;
  /** Text size in px of the 1920x1080 frame (the bot's `style.size`). */
  size?: number;
};

/** An arrow mark's shaft, from (x, y) by (w, h), and its head as SVG polyline points. */
export function arrowPath(mark: ScreenOverlay): { x2: number; y2: number; head: string } {
  const x2 = mark.x + (mark.w ?? 0);
  const y2 = mark.y + (mark.h ?? 0);
  const angle = Math.atan2(y2 - mark.y, x2 - mark.x);
  const barb = (turn: number) => `${x2 - ARROW_HEAD * Math.cos(angle + turn)},${y2 - ARROW_HEAD * Math.sin(angle + turn)}`;
  return { x2, y2, head: `${barb(0.5)} ${x2},${y2} ${barb(-0.5)}` };
}
