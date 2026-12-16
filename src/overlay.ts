/**
 * ⚡ fast mode's overlay marks: what a program's overlay actions draw over the shared screen on the
 * caller's page (program.ts Marks). Coordinates are pixels of the screen frame (SCREEN_WIDTH x
 * SCREEN_HEIGHT), as an act's are. The bot forwards each one to the page as an `overlay` bridge frame;
 * a mark stays until an overlay with its id and shape "clear" (or fast mode or the screen going off)
 * removes it. An id reused replaces its mark.
 *
 * circle: centred on (x, y), diameter w. arrow: from (x, y) to (x + w, y + h). box: top-left (x, y),
 * w by h. text: `text` at (x, y), `style.size` pixels tall. `style.color` is a CSS colour; marks are
 * amber without it.
 */
export type OverlayShape = "circle" | "arrow" | "box" | "text" | "clear";

export interface Overlay {
	id: string;
	shape: OverlayShape;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	text?: string;
	style?: { color?: string; size?: number };
}
