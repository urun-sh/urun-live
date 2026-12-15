/**
 * What happens on the shared browser's page, for the call's agent cursor and action log. A script in
 * an isolated world of the shown tab (page scripts never see it) queues trusted input, which the
 * screen share drains (`ACTIVITY_DRAIN`) a few times a second: pointer moves and presses at a 0-1
 * position of the viewport, typing in a field (named, its value never read), keys that act (Enter,
 * Tab, Escape), selects and scrolling. `open` is a tab opening or navigating, from the browser's
 * target events. No CDP binding: its `Runtime.bindingCalled` needs `Runtime.enable`, which pages can detect.
 */

export const ACTIVITY_WORLD = "urun-live";
const ACTIVITY_QUEUE = "__urunLiveActivity";
/** The queue holds at most this many entries between drains (moves collapse to the newest). */
const QUEUE_MAX = 100;
/** At most one pointer move per this long goes up. */
const MOVE_MS = 80;
/** A scroll is one entry until it pauses this long. */
const SCROLL_MS = 700;
const LABEL_MAX = 60;

export type BrowserActivity =
	| { kind: "move"; x: number; y: number }
	| { kind: "press"; x: number; y: number; label: string }
	| { kind: "type"; label: string }
	| { kind: "key"; key: string }
	| { kind: "select"; label: string }
	| { kind: "scroll" }
	| { kind: "open"; url: string };

export const ACTIVITY_SCRIPT = `(() => {
	if (window.top !== window || window.${ACTIVITY_QUEUE}) return;
	const queue = (window.${ACTIVITY_QUEUE} = []);
	const report = event => {
		const last = queue[queue.length - 1];
		if (event.kind === "move" && last && last.kind === "move") queue[queue.length - 1] = event;
		else if (queue.length < ${QUEUE_MAX}) queue.push(event);
	};
	const at = event => ({ x: event.clientX / innerWidth, y: event.clientY / innerHeight });
	const label = node => {
		const el = node instanceof Element ? node.closest("a,button,input,select,textarea,summary,label,[role],[contenteditable]") : null;
		if (!el) return "";
		const text = el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("placeholder")
			|| el.getAttribute("title") || el.getAttribute("alt") || (el instanceof HTMLInputElement ? el.name : el.innerText) || "";
		return text.replace(/\\s+/g, " ").trim().slice(0, ${LABEL_MAX});
	};
	let moved = 0;
	let typing = null;
	let scrolling = 0;
	addEventListener("mousemove", event => {
		if (!event.isTrusted || event.timeStamp - moved < ${MOVE_MS}) return;
		moved = event.timeStamp;
		report({ kind: "move", ...at(event) });
	}, { capture: true, passive: true });
	addEventListener("mousedown", event => {
		if (event.isTrusted) report({ kind: "press", ...at(event), label: label(event.target) });
	}, { capture: true, passive: true });
	addEventListener("input", event => {
		if (!event.isTrusted || event.target === typing || event.target instanceof HTMLSelectElement) return;
		typing = event.target;
		report({ kind: "type", label: label(event.target) });
	}, { capture: true, passive: true });
	addEventListener("focusin", event => { if (event.target !== typing) typing = null; }, { capture: true, passive: true });
	addEventListener("change", event => {
		if (event.isTrusted && event.target instanceof HTMLSelectElement) report({ kind: "select", label: label(event.target) });
	}, { capture: true, passive: true });
	addEventListener("keydown", event => {
		if (event.isTrusted && ["Enter", "Tab", "Escape"].includes(event.key)) report({ kind: "key", key: event.key });
	}, { capture: true, passive: true });
	addEventListener("wheel", event => {
		if (!event.isTrusted) return;
		if (event.timeStamp - scrolling > ${SCROLL_MS}) report({ kind: "scroll" });
		scrolling = event.timeStamp;
	}, { capture: true, passive: true });
})();`;

const clamp = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : undefined);
const text = (value: unknown): string => (typeof value === "string" ? value.slice(0, LABEL_MAX) : "");

/** Evaluated in the activity world: the page's title (Chromium's target events lag behind it) and
 *  what the page queued since the last drain, as JSON. */
export const ACTIVITY_DRAIN = `JSON.stringify({ title: document.title, events: globalThis.${ACTIVITY_QUEUE} ? globalThis.${ACTIVITY_QUEUE}.splice(0) : [] })`;

/** A drain's JSON: the page's title and its activities (entries that are not one are dropped). */
export function parseDrain(json: string): { title: string; activities: BrowserActivity[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		return { title: "", activities: [] };
	}
	if (typeof raw !== "object" || raw === null) return { title: "", activities: [] };
	const { title, events } = raw as Record<string, unknown>;
	return {
		title: typeof title === "string" ? title.trim() : "",
		activities: Array.isArray(events) ? events.map(parseActivity).filter(activity => activity !== undefined) : [],
	};
}

function parseActivity(raw: unknown): BrowserActivity | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const event = raw as Record<string, unknown>;
	const x = clamp(event.x);
	const y = clamp(event.y);
	switch (event.kind) {
		case "move":
			return x === undefined || y === undefined ? undefined : { kind: "move", x, y };
		case "press":
			return x === undefined || y === undefined ? undefined : { kind: "press", x, y, label: text(event.label) };
		case "type":
		case "select":
			return { kind: event.kind, label: text(event.label) };
		case "key":
			return event.key === "Enter" || event.key === "Tab" || event.key === "Escape" ? { kind: "key", key: event.key } : undefined;
		case "scroll":
			return { kind: "scroll" };
		default:
			return undefined;
	}
}

/** The action log's line for an activity; none for a pointer move or a click on nothing named (its ripple shows it). */
export function activityLine(activity: BrowserActivity): string | undefined {
	const quoted = (label: string) => (label ? ` “${label}”` : "");
	switch (activity.kind) {
		case "move":
			return undefined;
		case "press":
			return activity.label ? `Clicked “${activity.label}”` : undefined;
		case "type":
			return `Typing in${quoted(activity.label) || " a field"}`;
		case "select":
			return `Chose an option in${quoted(activity.label) || " a list"}`;
		case "key":
			return `Pressed ${activity.key}`;
		case "scroll":
			return "Scrolled";
		case "open":
			return openLine(activity.url);
	}
}

/** A tab opening or navigating to `url`: its host and path, shortened; none for a non-web page. */
function openLine(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	const where = `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
	return `Opened ${where.length > 80 ? `${where.slice(0, 79)}…` : where}`;
}
