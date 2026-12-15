/**
 * ⚡ fast mode's `overlay`: a mark the session draws over the shared screen on the caller's page, to
 * point at what it talks about. Coordinates are pixels of the published screen frame (SCREEN_WIDTH
 * x SCREEN_HEIGHT), as an act's are. The bot forwards each one to the page as an `overlay` bridge
 * frame; a mark stays until an overlay with its id and shape "clear" (or fast mode or the screen
 * going off) removes it. An id reused replaces its mark.
 *
 *   overlay({id, shape: circle|arrow|box|text|clear, x?, y?, w?, h?, text?, style?: {color?, size?}}) -> {ok}
 *
 * circle: centred on (x, y), diameter w. arrow: from (x, y) to (x + w, y + h). box: top-left (x, y),
 * w by h. text: `text` at (x, y), `style.size` pixels tall. `style.color` is a CSS colour; marks are
 * amber without it. The planner's program draws through the same frames (program.ts Marks).
 */
export const OVERLAY_SHAPES = ["circle", "arrow", "box", "text", "clear"] as const;
export type OverlayShape = (typeof OVERLAY_SHAPES)[number];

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

/** The `overlay` call's arguments as an Overlay, or the reason they are not one. */
export function parseOverlay(args: Record<string, unknown>): Overlay | string {
	const { id, shape } = args;
	if (typeof id !== "string" || !id) return "overlay needs an id";
	if (typeof shape !== "string" || !(OVERLAY_SHAPES as readonly string[]).includes(shape)) return `unknown overlay shape ${JSON.stringify(shape)}`;
	const overlay: Overlay = { id, shape: shape as OverlayShape };
	for (const key of ["x", "y", "w", "h"] as const) {
		const value = args[key];
		if (typeof value === "number" && Number.isFinite(value)) overlay[key] = value;
	}
	if (typeof args.text === "string") overlay.text = args.text.slice(0, 200);
	const style = typeof args.style === "object" && args.style !== null ? (args.style as Record<string, unknown>) : {};
	if (typeof style.color === "string") overlay.style = { color: style.color };
	if (typeof style.size === "number" && style.size > 0) overlay.style = { ...overlay.style, size: style.size };
	if (overlay.shape !== "clear" && (overlay.x === undefined || overlay.y === undefined)) return `${overlay.shape} needs x, y`;
	if (overlay.shape === "text" && !overlay.text) return "text needs text";
	return overlay;
}
