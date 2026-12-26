/**
 * ⚡ fast mode's `act`: one mouse, keyboard or navigation action a module's program runs (its keys,
 * pointer and browser.go actions), on the call's shown screen. On the shared browser it runs over CDP
 * on the tab the call shows (the Chromium omp's browser helper drives): `target.css` (or
 * `target.ax_ref`, a CDP backend node id) first, and the element's centre is the point; without a
 * target, or when it no longer resolves, the point is `x`, `y`. On the computer share's desktop it
 * runs through that desktop's input (XTest on an X display, the path omp's computer helpers use); a
 * desktop act needs `x`, `y`. Points are pixels of the screen frame (SCREEN_WIDTH x SCREEN_HEIGHT).
 *
 *   {kind: click|double_click|right_click|drag|scroll|move|type|key|navigate, x?, y?, path?,
 *    dx?, dy?, text?, keys?, url?, target?: {css?, ax_ref?}}
 *
 * `path` is [[x, y], ...]: a drag presses at its first point and releases at its last, a move
 * passes through every point. Without a path a drag goes from (x, y) by (dx, dy). `scroll` wheels
 * by (dx, dy) pixels at (x, y). `keys` is a list of chords pressed in turn, each key names joined
 * by "+" ("Control+a", "Shift+Tab", "Enter"). `navigate` loads `url` (http or https; a bare host
 * gets https://) in the shown tab with Page.navigate; it needs the shared browser. Every step
 * checks the act's signal: the caller's own input aborts it between steps.
 */
import { type CdpCommand, framePoint, virtualKeyCode } from "./human-input";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";
import type { ScreenInput } from "./screen-input";
import { keysymOf } from "./x11-input";

export const ACT_KINDS = ["click", "double_click", "right_click", "drag", "scroll", "move", "type", "key", "navigate"] as const;
export type ActKind = (typeof ACT_KINDS)[number];

export interface Point {
	x: number;
	y: number;
}

export interface Act {
	kind: ActKind;
	x?: number;
	y?: number;
	path?: Point[];
	dx?: number;
	dy?: number;
	text?: string;
	keys?: string[];
	url?: string;
	target?: { css?: string; ax_ref?: string };
}

export interface ActResult {
	ok: boolean;
	error?: string;
	ms: number;
}

/** The longest text one act types. */
export const MAX_ACT_TEXT = 2000;
/** A navigate waits at most this long for the new page to load; a slow page then goes on loading as the next step starts. */
const NAVIGATE_LOAD_MS = 10_000;
/** A drag or move steps at most this far between pointer events, so drag handlers see it move. */
const STEP_PX = 40;
const MAX_STEPS = 25;
/** One wheel notch on the desktop, in pixels of `dy`. */
const WHEEL_NOTCH_PX = 100;
const MOD_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** KeyboardEvent.key names by the lowercase spellings a chord may use. */
const KEY_NAMES: Record<string, string> = {
	alt: "Alt", option: "Alt", ctrl: "Control", control: "Control", meta: "Meta", cmd: "Meta", command: "Meta", super: "Meta", win: "Meta", shift: "Shift",
	enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape", backspace: "Backspace", delete: "Delete", del: "Delete",
	insert: "Insert", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown", space: " ",
	arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
};

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The `act` call's arguments as an Act, or the reason they are not one. */
export function parseAct(args: Record<string, unknown>): Act | string {
	const kind = args.kind;
	if (typeof kind !== "string" || !(ACT_KINDS as readonly string[]).includes(kind)) return `unknown act kind ${JSON.stringify(kind)}`;
	const act: Act = { kind: kind as ActKind };
	const x = finite(args.x);
	const y = finite(args.y);
	if (x !== undefined && y !== undefined) {
		act.x = x;
		act.y = y;
	}
	if (Array.isArray(args.path)) {
		const path: Point[] = [];
		for (const point of args.path) {
			const px = Array.isArray(point) ? finite(point[0]) : undefined;
			const py = Array.isArray(point) ? finite(point[1]) : undefined;
			if (px === undefined || py === undefined) return "path must be [[x, y], ...]";
			path.push({ x: px, y: py });
		}
		if (path.length) act.path = path;
	}
	const dx = finite(args.dx);
	const dy = finite(args.dy);
	if (dx !== undefined) act.dx = dx;
	if (dy !== undefined) act.dy = dy;
	if (typeof args.text === "string") act.text = args.text;
	if (Array.isArray(args.keys)) act.keys = args.keys.filter((key): key is string => typeof key === "string" && key.length > 0);
	else if (typeof args.keys === "string" && args.keys) act.keys = [args.keys];
	if (typeof args.url === "string" && args.url.trim()) act.url = args.url.trim();
	const target = args.target;
	if (typeof target === "object" && target !== null) {
		const { css, ax_ref } = target as Record<string, unknown>;
		const parsed: Act["target"] = {};
		if (typeof css === "string" && css) parsed.css = css;
		if (typeof ax_ref === "string" && ax_ref) parsed.ax_ref = ax_ref;
		if (parsed.css || parsed.ax_ref) act.target = parsed;
	}
	switch (act.kind) {
		case "type":
			if (!act.text) return "type needs text";
			if (act.text.length > MAX_ACT_TEXT) return `text over ${MAX_ACT_TEXT} characters`;
			break;
		case "key":
			if (!act.keys?.length) return "key needs keys";
			break;
		case "drag":
			if (!(act.path && act.path.length >= 2) && !(act.x !== undefined && (act.dx !== undefined || act.dy !== undefined)))
				return "drag needs a path of two points, or x, y and dx, dy";
			break;
		case "navigate": {
			if (!act.url) return "navigate needs url";
			const url = webUrl(act.url);
			if (!url) return `navigate needs an http or https url, not ${JSON.stringify(act.url)}`;
			act.url = url;
			break;
		}
		case "scroll":
			if (act.dx === undefined && act.dy === undefined) return "scroll needs dx or dy";
			break;
		default:
			break;
	}
	return act;
}

/** `raw` as an http(s) URL (a bare host gets https://), or undefined. */
function webUrl(raw: string): string | undefined {
	try {
		const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** A frame point as a point in a `width` x `height` source fit into the frame. */
export function sourcePoint(point: Point, width: number, height: number): Point {
	return framePoint(point.x / SCREEN_WIDTH, point.y / SCREEN_HEIGHT, width, height);
}

/** The pointer's way from `from` to `to`, in steps of at most STEP_PX, `to` last. */
export function stepsBetween(from: Point, to: Point): Point[] {
	const count = Math.min(MAX_STEPS, Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / STEP_PX)));
	return Array.from({ length: count }, (_, i) => ({ x: from.x + ((to.x - from.x) * (i + 1)) / count, y: from.y + ((to.y - from.y) * (i + 1)) / count }));
}

/** The frame points a pointer act goes through: its path, or (x, y) (and (x+dx, y+dy) for a drag). */
export function framePath(act: Act): Point[] | undefined {
	if (act.path) return act.path;
	if (act.x === undefined || act.y === undefined) return undefined;
	const at = { x: act.x, y: act.y };
	return act.kind === "drag" ? [at, { x: act.x + (act.dx ?? 0), y: act.y + (act.dy ?? 0) }] : [at];
}

/** One chord ("Control+Shift+t") as its modifiers and its key, KeyboardEvent.key names. */
export function parseChord(chord: string): { mods: string[]; key: string } {
	// A "+" key itself is the last part after a trailing "+": "Control++".
	const parts = chord.endsWith("++") ? [...chord.slice(0, -2).split("+"), "+"] : chord.split("+");
	const name = (part: string): string => (part.length === 1 ? part : (KEY_NAMES[part.toLowerCase()] ?? part.replace(/^f(\d+)$/, "F$1")));
	const key = name(parts.pop() ?? "");
	return { mods: parts.map(name), key };
}

function aborted(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("preempted by the user");
}

/** CDP Input commands for a pointer act at viewport points `points` (CSS pixels of the tab). */
export function browserPointerCommands(kind: ActKind, points: Point[], delta: { dx: number; dy: number }): CdpCommand[] {
	const mouse = (params: Record<string, unknown>): CdpCommand => ({ method: "Input.dispatchMouseEvent", params });
	const first = points[0];
	const last = points[points.length - 1];
	switch (kind) {
		case "click":
		case "double_click":
		case "right_click": {
			const button = kind === "right_click" ? "right" : "left";
			const bit = kind === "right_click" ? 2 : 1;
			const commands = [mouse({ type: "mouseMoved", x: first.x, y: first.y, button: "none", buttons: 0 })];
			for (let count = 1; count <= (kind === "double_click" ? 2 : 1); count++) {
				commands.push(mouse({ type: "mousePressed", x: first.x, y: first.y, button, buttons: bit, clickCount: count }));
				commands.push(mouse({ type: "mouseReleased", x: first.x, y: first.y, button, buttons: 0, clickCount: count }));
			}
			return commands;
		}
		case "move": {
			const commands = [mouse({ type: "mouseMoved", x: first.x, y: first.y, button: "none", buttons: 0 })];
			for (let i = 1; i < points.length; i++) {
				for (const step of stepsBetween(points[i - 1], points[i])) commands.push(mouse({ type: "mouseMoved", x: step.x, y: step.y, button: "none", buttons: 0 }));
			}
			return commands;
		}
		case "drag": {
			const commands = [
				mouse({ type: "mouseMoved", x: first.x, y: first.y, button: "none", buttons: 0 }),
				mouse({ type: "mousePressed", x: first.x, y: first.y, button: "left", buttons: 1, clickCount: 1 }),
			];
			for (let i = 1; i < points.length; i++) {
				for (const step of stepsBetween(points[i - 1], points[i])) commands.push(mouse({ type: "mouseMoved", x: step.x, y: step.y, button: "left", buttons: 1 }));
			}
			commands.push(mouse({ type: "mouseReleased", x: last.x, y: last.y, button: "left", buttons: 0, clickCount: 1 }));
			return commands;
		}
		case "scroll":
			return [
				mouse({ type: "mouseMoved", x: first.x, y: first.y, button: "none", buttons: 0 }),
				mouse({ type: "mouseWheel", x: first.x, y: first.y, deltaX: delta.dx, deltaY: delta.dy }),
			];
		default:
			return [];
	}
}

/** CDP key events for one chord: modifiers down, the key down and up, modifiers up. */
export function browserChordCommands(chord: string): CdpCommand[] {
	const { mods, key } = parseChord(chord);
	const key_ = (type: string, name: string, modifiers: number, text?: string): CdpCommand => {
		const code = name in MOD_BITS ? `${name}Left` : name === " " ? "Space" : name.length === 1 ? (/[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : /[0-9]/.test(name) ? `Digit${name}` : "") : name;
		const vk = virtualKeyCode(name, code);
		return {
			method: "Input.dispatchKeyEvent",
			params: { type, key: name, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) },
		};
	};
	const commands: CdpCommand[] = [];
	let modifiers = 0;
	for (const mod of mods) {
		modifiers |= MOD_BITS[mod] ?? 0;
		commands.push(key_("rawKeyDown", mod, modifiers));
	}
	// A printable key types itself unless a shortcut modifier is down (Control+c copies).
	const printable = key === "Enter" || key.length === 1;
	const text = printable && !(modifiers & (MOD_BITS.Control | MOD_BITS.Meta | MOD_BITS.Alt)) ? (key === "Enter" ? "\r" : key) : undefined;
	commands.push(key_(text ? "keyDown" : "rawKeyDown", key, modifiers, text));
	commands.push(key_("keyUp", key, modifiers));
	for (const mod of [...mods].reverse()) {
		modifiers &= ~(MOD_BITS[mod] ?? 0);
		commands.push(key_("keyUp", mod, modifiers));
	}
	return commands;
}

/** The shown browser tab, as the executor needs it. */
export interface BrowserTab {
	send(method: string, params: Record<string, unknown>): Promise<unknown>;
	/** The tab's viewport in CSS pixels, fit into the frame. */
	viewport: { width: number; height: number };
}

/** The centre of `target` in the tab's viewport, scrolled into view; undefined when it does not resolve. */
async function targetPoint(tab: BrowserTab, target: NonNullable<Act["target"]>): Promise<Point | undefined> {
	if (target.css) {
		const expression = `(() => { const el = document.querySelector(${JSON.stringify(target.css)}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`;
		const { result } = (await tab.send("Runtime.evaluate", { expression, returnByValue: true })) as { result: { value: [number, number] | null } };
		if (result.value) return { x: result.value[0], y: result.value[1] };
	}
	if (target.ax_ref && /^\d+$/.test(target.ax_ref)) {
		const backendNodeId = Number(target.ax_ref);
		await tab.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
		const { quads } = (await tab.send("DOM.getContentQuads", { backendNodeId })) as { quads: number[][] };
		const quad = quads[0];
		if (quad?.length === 8) return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
	}
	return undefined;
}

/** Runs `act` on the shown browser tab. */
export async function runBrowserAct(tab: BrowserTab, act: Act, signal: AbortSignal): Promise<void> {
	const { width, height } = tab.viewport;
	let commands: CdpCommand[];
	if (act.kind === "navigate") {
		aborted(signal);
		// The old page is marked, so the load wait below ends only on the new one.
		await tab.send("Runtime.evaluate", { expression: "window.__urunLiveLeft = true" }).catch(() => undefined);
		const { errorText } = (await tab.send("Page.navigate", { url: act.url })) as { errorText?: string };
		if (errorText) throw new Error(`navigate to ${act.url} failed: ${errorText}`);
		// The next step acts on the new page: wait for it to load. While another site's renderer takes over,
		// the tab answers nothing ("Not attached to an active page").
		const deadline = Date.now() + NAVIGATE_LOAD_MS;
		while (Date.now() < deadline) {
			aborted(signal);
			const state = await tab.send("Runtime.evaluate", { expression: "!window.__urunLiveLeft && document.readyState", returnByValue: true }).catch(() => undefined);
			if ((state as { result?: { value?: unknown } } | undefined)?.result?.value === "complete") return;
			await Bun.sleep(100);
		}
		return;
	}
	if (act.kind === "type") {
		if (act.target) await clickTarget(tab, act, signal);
		commands = [{ method: "Input.insertText", params: { text: act.text ?? "" } }];
	} else if (act.kind === "key") {
		if (act.target) await clickTarget(tab, act, signal);
		commands = (act.keys ?? []).flatMap(browserChordCommands);
	} else {
		const target = act.target ? await targetPoint(tab, act.target).catch(() => undefined) : undefined;
		const frame = framePath(act);
		let points: Point[];
		if (target) points = act.kind === "drag" ? [target, ...(frame?.slice(1).map(point => sourcePoint(point, width, height)) ?? [{ x: target.x + (act.dx ?? 0), y: target.y + (act.dy ?? 0) }])] : [target];
		else if (frame) points = frame.map(point => sourcePoint(point, width, height));
		else throw new Error(act.target ? "the target matched nothing and the act has no x, y" : `${act.kind} needs x, y, a path or a target`);
		commands = browserPointerCommands(act.kind, points, { dx: act.dx ?? 0, dy: act.dy ?? 0 });
	}
	for (const { method, params } of commands) {
		aborted(signal);
		await tab.send(method, params);
	}
}

/** Focuses a typing act's target with a click first. */
async function clickTarget(tab: BrowserTab, act: Act, signal: AbortSignal): Promise<void> {
	const { x, y, target } = act;
	await runBrowserAct(tab, { kind: "click", ...(x !== undefined && y !== undefined ? { x, y } : {}), target }, signal);
}

/** Runs `act` on the computer share's desktop through its input `screen`. */
export async function runDesktopAct(screen: ScreenInput, act: Act, signal: AbortSignal): Promise<void> {
	if (act.kind === "navigate") throw new Error("navigate needs the shared browser on screen");
	const frame = framePath(act);
	const points = frame?.map(point => sourcePoint(point, screen.width, screen.height));
	if (act.kind === "type" || act.kind === "key") {
		if (points) {
			screen.move(points[0].x, points[0].y);
			screen.button(1, true);
			screen.button(1, false);
		}
		if (act.kind === "type") {
			aborted(signal);
			await screen.type(act.text ?? "");
			return;
		}
		for (const chord of act.keys ?? []) {
			aborted(signal);
			const { mods, key } = parseChord(chord);
			const keysyms = [...mods, key].map(name => keysymOf(name));
			if (keysyms.some(keysym => keysym === undefined)) throw new Error(`the desktop cannot press ${chord}`);
			for (const keysym of keysyms) await screen.key(keysym as number, true);
			for (const keysym of [...keysyms].reverse()) await screen.key(keysym as number, false);
		}
		return;
	}
	if (!points) throw new Error(`${act.kind} on the desktop needs x, y or a path`);
	const [first] = points;
	screen.move(first.x, first.y);
	switch (act.kind) {
		case "click":
		case "right_click":
		case "double_click": {
			const button = act.kind === "right_click" ? 3 : 1;
			for (let i = 0; i < (act.kind === "double_click" ? 2 : 1); i++) {
				screen.button(button, true);
				screen.button(button, false);
			}
			return;
		}
		case "move":
		case "drag": {
			if (act.kind === "drag") screen.button(1, true);
			try {
				for (let i = 1; i < points.length; i++) {
					for (const step of stepsBetween(points[i - 1], points[i])) {
						aborted(signal);
						screen.move(step.x, step.y);
					}
				}
			} finally {
				if (act.kind === "drag") screen.button(1, false);
			}
			return;
		}
		case "scroll":
			// Buttons 4/5 scroll up/down, 6/7 left/right, a notch per WHEEL_NOTCH_PX.
			for (const [delta, back, forward] of [[act.dy ?? 0, 4, 5], [act.dx ?? 0, 6, 7]] as const) {
				const notches = Math.round(delta / WHEEL_NOTCH_PX) || Math.sign(delta);
				for (let i = 0; i < Math.abs(notches); i++) {
					aborted(signal);
					screen.button(notches < 0 ? back : forward, true);
					screen.button(notches < 0 ? back : forward, false);
				}
			}
			return;
		default:
			return;
	}
}
