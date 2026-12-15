/// <reference lib="dom" />
/**
 * The overlay window's page (overlay.html): draws the call page's marks and pointer as its stage
 * does, in a box of the shared screen's shape fit whole to the display.
 */
import type { DesktopOverlay } from "../../page/src/desktop";
import { arrowPath, BOX_H, BOX_W, CIRCLE_D, CURSOR, type ScreenOverlay } from "../../page/src/screenOverlay";
import type { OverlayApi } from "./overlay-preload";

declare global {
	interface Window {
		urunOverlay: OverlayApi;
	}
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>, ...children: Node[]): SVGElementTagNameMap[K] {
	const element = document.createElementNS(SVG_NS, name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
	element.append(...children);
	return element;
}

/** One mark, as the page's OverlayMark draws it (page/src/CallRoom.tsx). */
function markElement(mark: ScreenOverlay): SVGElement {
	const element = (() => {
		switch (mark.shape) {
			case "circle":
				return svg("circle", { cx: mark.x, cy: mark.y, r: (mark.w ?? CIRCLE_D) / 2 });
			case "box":
				return svg("rect", { x: mark.x, y: mark.y, width: mark.w ?? BOX_W, height: mark.h ?? BOX_H, rx: 8 });
			case "text":
				return svg("text", { x: mark.x, y: mark.y }, document.createTextNode(mark.text ?? ""));
			case "arrow": {
				const { x2, y2, head } = arrowPath(mark);
				return svg("g", {}, svg("line", { x1: mark.x, y1: mark.y, x2, y2 }), svg("polyline", { points: head }));
			}
		}
	})();
	if (mark.color) element.style.color = mark.color;
	if (mark.size) element.style.fontSize = `${mark.size}px`;
	return element;
}

const marks = document.getElementById("marks");
const cursor = document.getElementById("cursor");
let clicks = 0;

window.urunOverlay.onDraw(overlay => {
	marks?.replaceChildren(...overlay.marks.map(markElement));
	if (!cursor) return;
	const { pointer } = overlay;
	cursor.hidden = pointer === null;
	if (!pointer) {
		clicks = 0;
		return;
	}
	cursor.style.left = `${pointer.x * 100}%`;
	cursor.style.top = `${pointer.y * 100}%`;
	// A new click plays the ripple again.
	if (pointer.clicks > clicks) {
		cursor.querySelector("i")?.remove();
		cursor.prepend(document.createElement("i"));
	}
	clicks = pointer.clicks;
});

cursor?.append(svg("svg", { viewBox: "0 0 24 24" }, svg("path", { d: CURSOR })));
