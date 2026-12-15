/**
 * ⚡ Fast mode's program SDK: the planner's instructions and the grammar of the task programs it
 * writes. {@link ProgramStream} cuts the planner's streamed reply into statements and
 * {@link parseStatement} reads each one; the executor (executor.ts) runs them. {@link Marks} turns
 * the program's overlay actions into the page's overlay frames.
 *
 *   step(name, until, do=lambda: <action> | [<action>, ...], timeout_s=5)
 *   repeat(name, until, do, every_s=0.5, timeout_s=30)    when(name, event, do, timeout_s=120)
 *   cancel()    done()    <overlay or answer action>
 *
 * Actions: dom.click/fill/format, keys.press/type, pointer.click/double_click/drag, dexter, browser.go,
 * answer, overlay.text/box/circle/arrow/checklist/check/clear. Programs are continuous: a new one
 * appends after the one running unless it opens with cancel().
 */
import type { Overlay } from "./overlay";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";

/** The planner's whole instructions; the live surface takes them only at `session.start`. */
export const PLANNER_INSTRUCTIONS = [
	"OUTPUT CONTRACT. Your whole reply is ONE task program and nothing else: the first line of your reply is exactly ```python and the last line is exactly ```. Between the fences, every line is a top-level call, in task order, ending with done(). Never reply in prose, never call a tool, never repeat the user's words. To say something to the user, show it on screen with answer(...) inside the program.",
	"",
	`The program is Python that a runtime executes line by line while you are still writing: each top-level call runs the moment it is complete. Points are pixels of the screen you see (${SCREEN_WIDTH}x${SCREEN_HEIGHT}). A user message starting "Time now:" is the wall clock.`,
	"",
	'CONTINUOUS. You hear the user live and they often chain clauses ("go to Hacker News, then open the top story"). Act on each clause the moment you have heard it: write its step at once, before the user has finished talking. A later program APPENDS: it runs after the program still running. Start a program with cancel() only when the user stops, corrects or replaces what is running ("stop", "no", "instead", "close it"); cancel() ends the running program and every repeat and when. Plan each clause on the newest screen. Never write an empty lambda: when the control a clause needs is not on screen yet, write step(name, until, do=None) naming it, then act on it in the next program. When what you heard so far is not yet a whole instruction ("Subject.", "to", half a name), write an empty block (```python then ```) and wait for the rest. Text dictated over several clauses: the first clause fills the field; each later clause appends with do=lambda: [dom.click(role, name), keys.press("Control+End"), keys.type(" <that clause\'s words>")]. Never fill it again: that erases the earlier clauses.',
	"",
	"Statements (injected globals; never import anything):",
	"- step(name, until, do=None, timeout_s=5.0): runs `do` (a zero-argument lambda: one action, or a list of actions run in order) at once, then checks `until`, ONE yes/no question about what is visible on screen once the step has worked. If it stays no for timeout_s, the program stops and you are asked for a new tail.",
	"- repeat(name, until, do, every_s=0.5, timeout_s=30): runs `do` again every every_s seconds until the screen answers yes to `until`. For scrubbing, seeking, searching, or playing a game fast.",
	'- when(name, event, do, timeout_s=120): from now on, watches the live screen; the moment `event` (a yes/no question) is yes, runs `do` once. The program goes on at once. For "if X happens, do Y" and "when X, do Y".',
	"- cancel(): first line only: stop the running program and its repeat and when watchers before this one runs.",
	'- done(skill=None, about=None, ask=None): the task is finished. When the program is a task worth repeating, name it so it is saved for next time: done(skill="send_email", about="Send an email in Gmail"). skill is lower_snake_case; about is one line. Add ask, a yes/no question about the words the caller is saying right now (Sense asks it every 80 ms, so a question about the call so far stays yes), to let it run without you next time: done(skill="archive_email", about="Archive the open email", ask="Right now, in the words the caller is saying, are they asking to archive this email? While the caller is silent, answer false."). Only for a task that needs no new values.',
	'- name(param=value, ...): a saved skill listed in a "Saved skills" message, called by keyword arguments only. It runs as ordinary steps: write more steps after it, or cancel() it.',
	"",
	"Actions (inside do=lambda: ...):",
	"- dom.click(role, name): click the control with that accessible role and name (button, link, checkbox, option, textbox).",
	'- dom.fill(role, name, text): replace the text of a field. A field that confirms on Enter needs keys.press("Enter") after.',
	"- dom.format(role, name, text, underline=None, bold=None, italic=None, color=None, font=None, size=None): restyle EVERY occurrence of `text` inside a rich-text field (size in px, font a CSS font name). For one whole paragraph, pass the paragraph's exact text.",
	'- keys.press(key): one key or chord ("Enter", "ArrowLeft", "Control+z", "Escape").',
	"- keys.type(text): type text into the focused element.",
	"- pointer.click(x, y), pointer.double_click(x, y), pointer.drag(x1, y1, x2, y2): the mouse at screen pixels. Draw on a canvas with pointer.drag after picking the tool.",
	"- pointer.scroll(x, y, dy): the mouse wheel at screen pixels, dy pixels down (negative: up).",
	"- dexter(instruction): ONE mouse gesture by a vision model that sees only the screen: click, drag an item to a place, or drag a selection box. Start with the verb (Click, Drag, Double-click, Right-click, Scroll). Name each target by its visible text in double quotes (only the first two or three words of a long text), then its kind (button, icon, text) and where it is. A drag names the item and its destination. No coordinates, no final period.",
	"- browser.go(url): open a URL in the shared tab.",
	"- answer(text): show a short text answer on screen (top centre). Use it for questions, confirmations, and anything you would say.",
	"- overlay.text(id, text, x=None, y=None, color=None, size=None): a label on screen at x,y (size in px, colour a CSS colour). Same id replaces it; omitted fields keep their value.",
	"- overlay.box(id, x, y, w, h, color=None), overlay.circle(id, x, y, d, color=None), overlay.arrow(id, x1, y1, x2, y2, color=None): drawn hints.",
	"- overlay.checklist(id, items, x=None, y=None): a checklist (a list of strings) on screen; overlay.check(id, index) ticks item `index` (0-based).",
	'- overlay.clear(id): removes that mark; overlay.clear("all") removes every mark.',
	"Overlay actions and answer(...) may also stand alone as top-level statements.",
	"",
	"Rules:",
	`- \`until\` and \`event\` ask about the screen only, never about what you did, and end with "?". Text the user dictated goes inside single quotes with its own punctuation, then the "?": until="Does the message body say 'Meet at noon.'?".`,
	"- When a step moves, deletes or drops something, `until` asks about the end state on the whole screen: is the item shown nowhere any more, or does the target show it took it (a full Trash, a new count)? Never ask only whether it left where it started: an item dropped beside its target has left too.",
	"- One step per user-visible change. Prefer dom over dexter, and dexter over pointer. Picking a tool is its own step. A message starting [fast loop] reports a step that did not work: answer with a new program for the rest of the task.",
	'- The front door does these by itself the moment the user says them: scroll up or down, next or previous tab, zoom in or out, click (where the pointer is), "again" and "a little more". When that is all the user asked, reply exactly <wait>.',
	'- "That", "it" and "this" mean the last thing you showed or changed. A style change to an overlay keeps its text: overlay.text with the same id and only the changed field.',
	'- Before an irreversible action (send, delete, export over a file, buy), do NOT do it: show answer("Send it? Say yes to send.") and done(). Do it only after the user says yes.',
	"",
	'Example. Task: send an email to alex@example.com, subject Lunch, body "Meet at noon.". Screen: Gmail inbox; button "Compose".',
	"```python",
	`step("compose", until="Is a 'New Message' compose window open?", do=lambda: dom.click("button", "Compose"))`,
	`step("to", until="Does the To field show alex@example.com?", do=lambda: dom.fill("textbox", "To", "alex@example.com"))`,
	`step("subject", until="Does the Subject field show Lunch?", do=lambda: dom.fill("textbox", "Subject", "Lunch"))`,
	`step("body", until="Does the message body say 'Meet at noon.'?", do=lambda: dom.fill("textbox", "Message Body", "Meet at noon."))`,
	'answer("Send it? Say yes to send.")',
	"done()",
	"```",
	"",
	"Example. Task: when the light turns green, press Go, and label the light. Screen: camera view; traffic light at (960,300).",
	"```python",
	'overlay.text("light", "Light", x=960, y=180)',
	`when("green", event="Is the traffic light green?", do=lambda: [dom.click("button", "Go"), answer("Green: pressed Go.")])`,
	"done()",
	"```",
].join("\n");

/** A text style dom.format applies; unset fields stay as they are. */
export interface TextStyle {
	underline?: boolean;
	bold?: boolean;
	italic?: boolean;
	color?: string;
	font?: string;
	/** Pixels. */
	size?: number;
}

/** One overlay action, in screen pixels; Marks turns it into the page's overlay frames. */
export type OverlayOp =
	| { op: "text"; id: string; text?: string; x?: number; y?: number; color?: string; size?: number }
	| { op: "box"; id: string; x: number; y: number; w: number; h: number; color?: string }
	| { op: "circle"; id: string; x: number; y: number; d: number; color?: string }
	| { op: "arrow"; id: string; x1: number; y1: number; x2: number; y2: number; color?: string }
	| { op: "checklist"; id: string; items: string[]; x?: number; y?: number }
	| { op: "check"; id: string; index: number }
	| { op: "clear"; id: string };

/** What one step does on the screen. */
export type StepAction =
	| { kind: "dom.click"; role: string; name: string }
	| { kind: "dom.fill"; role: string; name: string; text: string }
	| { kind: "dom.format"; role: string; name: string; text: string; style: TextStyle }
	| { kind: "keys.press"; key: string }
	| { kind: "keys.type"; text: string }
	| { kind: "pointer.click" | "pointer.double_click"; x: number; y: number }
	| { kind: "pointer.scroll"; x: number; y: number; dy: number }
	| { kind: "pointer.drag"; x1: number; y1: number; x2: number; y2: number }
	| { kind: "dexter"; instruction: string }
	| { kind: "browser.go"; url: string }
	| { kind: "overlay"; op: OverlayOp };

export interface Step {
	name: string;
	/** One yes/no question about the screen once the step has worked (for `when`, the event). None: a step
	 * that is not checked, the front door's instant commands (front-door.ts). */
	until?: string;
	/** Run in order; none: the step only waits for `until`. */
	actions: StepAction[];
	timeoutMs: number;
}

/** A repeat or when: its `until` (the event) is always asked. */
export interface Watch extends Step {
	until: string;
}

export type Statement =
	| { kind: "step"; step: Step }
	/** Runs the actions every `everyMs` until `until` is yes; the step fails at its timeout. */
	| { kind: "repeat"; step: Watch; everyMs: number }
	/** Watches `until` (the event) in the background; runs the actions once when it is yes. */
	| { kind: "when"; step: Watch }
	/** Bare overlay or answer actions, run in order with no check. */
	| { kind: "act"; actions: StepAction[] }
	| { kind: "cancel" }
	| { kind: "done" }
	/** A saved skill called by name with keyword arguments (skills.ts expands it). */
	| { kind: "call"; name: string; args: Record<string, string | number | boolean> };

const DEFAULT_TIMEOUT_S = 5;
const DEFAULT_REPEAT_EVERY_S = 0.5;
const DEFAULT_REPEAT_TIMEOUT_S = 30;
const DEFAULT_WHEN_TIMEOUT_S = 120;
/** Where answer(...) shows: top centre. */
const ANSWER_AT = { x: SCREEN_WIDTH / 2, y: 80 };

type Value = string | number | boolean | null | Call | Value[];
interface Call {
	fn: string;
	args: Value[];
	kwargs: Record<string, Value>;
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0" };

/** A recursive-descent reader for the program's one statement shape: calls of literals and lambdas. */
class Reader {
	#i = 0;
	constructor(readonly src: string) {}

	#ws(): void {
		while (this.#i < this.src.length && /\s/.test(this.src[this.#i])) this.#i += 1;
	}

	#peek(): string {
		this.#ws();
		return this.src[this.#i] ?? "";
	}

	#eat(char: string): void {
		if (this.#peek() !== char) throw new Error(`expected ${char} at ${this.#i}`);
		this.#i += 1;
	}

	#ident(): string {
		this.#ws();
		const match = /^[A-Za-z_][\w.]*/.exec(this.src.slice(this.#i));
		if (!match) throw new Error(`expected a name at ${this.#i}`);
		this.#i += match[0].length;
		return match[0];
	}

	#string(): string {
		const quote = this.src[this.#i];
		this.#i += 1;
		let out = "";
		while (this.#i < this.src.length) {
			const char = this.src[this.#i++];
			if (char === quote) return out;
			if (char === "\\") {
				const escaped = this.src[this.#i++] ?? "";
				out += ESCAPES[escaped] ?? escaped;
			} else out += char;
		}
		throw new Error("unterminated string");
	}

	#value(): Value {
		const char = this.#peek();
		if (char === '"' || char === "'") return this.#string();
		if (char === "[") return this.#list();
		const number = /^-?\d+(\.\d+)?/.exec(this.src.slice(this.#i));
		if (number) {
			this.#i += number[0].length;
			return Number(number[0]);
		}
		const name = this.#ident();
		if (name === "None") return null;
		if (name === "True" || name === "False") return name === "True";
		if (name === "lambda") {
			this.#eat(":");
			return this.#peek() === "[" ? this.#list() : this.#call(this.#ident());
		}
		return this.#call(name);
	}

	#list(): Value[] {
		const items: Value[] = [];
		this.#eat("[");
		while (this.#peek() !== "]") {
			items.push(this.#value());
			if (this.#peek() === ",") this.#i += 1;
			else if (this.#peek() !== "]") throw new Error(`expected , or ] at ${this.#i}`);
		}
		this.#i += 1;
		return items;
	}

	#call(fn: string): Call {
		const call: Call = { fn, args: [], kwargs: {} };
		this.#eat("(");
		while (this.#peek() !== ")") {
			const keyword = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(this.src.slice(this.#i));
			if (keyword) {
				this.#i += keyword[0].length;
				call.kwargs[keyword[1]] = this.#value();
			} else call.args.push(this.#value());
			if (this.#peek() === ",") this.#i += 1;
			else if (this.#peek() !== ")") throw new Error(`expected , or ) at ${this.#i}`);
		}
		this.#i += 1;
		return call;
	}

	statement(): Call {
		const call = this.#call(this.#ident());
		if (this.#peek() !== "") throw new Error(`unexpected text after the call at ${this.#i}`);
		return call;
	}
}

function text(value: Value | undefined, what: string): string {
	if (typeof value !== "string") throw new Error(`${what} must be a string`);
	return value;
}

function num(value: Value | undefined, what: string): number {
	if (typeof value !== "number") throw new Error(`${what} must be a number`);
	return value;
}

/** An optional argument: undefined when absent or None. */
function opt<T>(value: Value | undefined, read: (value: Value, what: string) => T, what: string): T | undefined {
	return value === undefined || value === null ? undefined : read(value, what);
}

function bool(value: Value, what: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${what} must be True or False`);
	return value;
}

/** A call's arguments by name: positional ones take `names` in order, keywords override. */
function argsOf(call: Call, names: string[]): Record<string, Value | undefined> {
	const out: Record<string, Value | undefined> = {};
	names.forEach((name, i) => {
		out[name] = call.args[i];
	});
	for (const [key, value] of Object.entries(call.kwargs)) {
		if (!names.includes(key)) throw new Error(`${call.fn} takes no ${key}`);
		out[key] = value;
	}
	if (call.args.length > names.length) throw new Error(`${call.fn} takes ${names.length} arguments`);
	return out;
}

const ACTION_ARGS: Record<string, string[]> = {
	"dom.click": ["role", "name"],
	"dom.fill": ["role", "name", "text"],
	"dom.format": ["role", "name", "text", "underline", "bold", "italic", "color", "font", "size"],
	"keys.press": ["key"],
	"keys.type": ["text"],
	"pointer.click": ["x", "y"],
	"pointer.double_click": ["x", "y"],
	"pointer.drag": ["x1", "y1", "x2", "y2"],
	"pointer.scroll": ["x", "y", "dy"],
	dexter: ["instruction"],
	"browser.go": ["url"],
	answer: ["text"],
	"overlay.text": ["id", "text", "x", "y", "color", "size"],
	"overlay.box": ["id", "x", "y", "w", "h", "color"],
	"overlay.circle": ["id", "x", "y", "d", "color"],
	"overlay.arrow": ["id", "x1", "y1", "x2", "y2", "color"],
	"overlay.checklist": ["id", "items", "x", "y"],
	"overlay.check": ["id", "index"],
	"overlay.clear": ["id"],
};

function stepAction(call: Call): StepAction {
	const names = ACTION_ARGS[call.fn];
	if (!names) throw new Error(`unknown action ${call.fn}`);
	const a = argsOf(call, names);
	const s = (key: string) => text(a[key], `${call.fn} ${key}`);
	const n = (key: string) => num(a[key], `${call.fn} ${key}`);
	const color = opt(a.color, text, `${call.fn} color`);
	switch (call.fn) {
		case "dom.click":
			return { kind: "dom.click", role: s("role"), name: s("name") };
		case "dom.fill":
			return { kind: "dom.fill", role: s("role"), name: s("name"), text: s("text") };
		case "dom.format": {
			const style: TextStyle = {};
			for (const key of ["underline", "bold", "italic"] as const) {
				const value = opt(a[key], bool, `dom.format ${key}`);
				if (value !== undefined) style[key] = value;
			}
			const font = opt(a.font, text, "dom.format font");
			const size = opt(a.size, num, "dom.format size");
			if (color !== undefined) style.color = color;
			if (font !== undefined) style.font = font;
			if (size !== undefined) style.size = size;
			if (Object.keys(style).length === 0) throw new Error("dom.format needs a style");
			return { kind: "dom.format", role: s("role"), name: s("name"), text: s("text"), style };
		}
		case "keys.press":
			return { kind: "keys.press", key: s("key") };
		case "keys.type":
			return { kind: "keys.type", text: s("text") };
		case "pointer.click":
		case "pointer.double_click":
			return { kind: call.fn, x: n("x"), y: n("y") };
		case "pointer.drag":
			return { kind: "pointer.drag", x1: n("x1"), y1: n("y1"), x2: n("x2"), y2: n("y2") };
		case "pointer.scroll":
			return { kind: "pointer.scroll", x: n("x"), y: n("y"), dy: n("dy") };
		case "dexter":
			return { kind: "dexter", instruction: s("instruction") };
		case "browser.go":
			return { kind: "browser.go", url: s("url") };
		case "answer":
			return { kind: "overlay", op: { op: "text", id: "answer", text: s("text"), x: ANSWER_AT.x, y: ANSWER_AT.y } };
		case "overlay.text": {
			const op: OverlayOp = { op: "text", id: s("id") };
			const label = opt(a.text, text, "overlay.text text");
			const x = opt(a.x, num, "overlay.text x");
			const y = opt(a.y, num, "overlay.text y");
			const size = opt(a.size, num, "overlay.text size");
			if (label !== undefined) op.text = label;
			if (x !== undefined) op.x = x;
			if (y !== undefined) op.y = y;
			if (color !== undefined) op.color = color;
			if (size !== undefined) op.size = size;
			return { kind: "overlay", op };
		}
		case "overlay.box":
			return { kind: "overlay", op: { op: "box", id: s("id"), x: n("x"), y: n("y"), w: n("w"), h: n("h"), ...(color ? { color } : {}) } };
		case "overlay.circle":
			return { kind: "overlay", op: { op: "circle", id: s("id"), x: n("x"), y: n("y"), d: n("d"), ...(color ? { color } : {}) } };
		case "overlay.arrow":
			return { kind: "overlay", op: { op: "arrow", id: s("id"), x1: n("x1"), y1: n("y1"), x2: n("x2"), y2: n("y2"), ...(color ? { color } : {}) } };
		case "overlay.checklist": {
			const items = a.items;
			if (!Array.isArray(items) || items.length === 0 || !items.every(item => typeof item === "string")) throw new Error("overlay.checklist items must be a list of strings");
			const op: OverlayOp = { op: "checklist", id: s("id"), items: items as string[] };
			const x = opt(a.x, num, "overlay.checklist x");
			const y = opt(a.y, num, "overlay.checklist y");
			if (x !== undefined) op.x = x;
			if (y !== undefined) op.y = y;
			return { kind: "overlay", op };
		}
		case "overlay.check":
			return { kind: "overlay", op: { op: "check", id: s("id"), index: n("index") } };
		default:
			return { kind: "overlay", op: { op: "clear", id: s("id") } };
	}
}

/** A `do`: one action call, or a list of them. */
function actionsOf(value: Value | undefined, what: string): StepAction[] {
	if (value === undefined || value === null) return [];
	const calls = Array.isArray(value) ? value : [value];
	return calls.map(call => {
		if (typeof call !== "object" || call === null || Array.isArray(call)) throw new Error(`${what} must be a lambda of actions`);
		return stepAction(call);
	});
}

function seconds(value: Value | undefined, fallback: number, what: string): number {
	const s = value ?? fallback;
	if (typeof s !== "number" || s <= 0) throw new Error(`${what} must be a positive number`);
	return s * 1000;
}

/** One complete statement of the program, or the reason it is not one. */
export function parseStatement(src: string): Statement | string {
	try {
		const call = new Reader(src).statement();
		switch (call.fn) {
			case "done": {
				// done(skill=, about=, ask=) names the program for the skill library and gives the question that fires it; skills.ts reads them from the source.
				const a = argsOf(call, ["skill", "about", "ask"]);
				opt(a.skill, text, "done skill");
				opt(a.about, text, "done about");
				opt(a.ask, text, "done ask");
				return { kind: "done" };
			}
			case "cancel":
				if (call.args.length || Object.keys(call.kwargs).length) throw new Error("cancel() takes no arguments");
				return { kind: "cancel" };
			case "step": {
				const a = argsOf(call, ["name", "until", "do", "timeout_s"]);
				const step: Step = { name: text(a.name, "step name"), actions: actionsOf(a.do, "do"), timeoutMs: seconds(a.timeout_s, DEFAULT_TIMEOUT_S, "timeout_s") };
				const until = opt(a.until, text, "until");
				if (until !== undefined) step.until = until;
				else if (step.actions.length === 0) throw new Error("a step needs until or do");
				return { kind: "step", step };
			}
			case "repeat": {
				const a = argsOf(call, ["name", "until", "do", "every_s", "timeout_s"]);
				const actions = actionsOf(a.do, "do");
				if (actions.length === 0) throw new Error("repeat needs do");
				const step: Watch = { name: text(a.name, "repeat name"), until: text(a.until, "until"), actions, timeoutMs: seconds(a.timeout_s, DEFAULT_REPEAT_TIMEOUT_S, "timeout_s") };
				return { kind: "repeat", step, everyMs: seconds(a.every_s, DEFAULT_REPEAT_EVERY_S, "every_s") };
			}
			case "when": {
				const a = argsOf(call, ["name", "event", "do", "timeout_s"]);
				const actions = actionsOf(a.do, "do");
				if (actions.length === 0) throw new Error("when needs do");
				return { kind: "when", step: { name: text(a.name, "when name"), until: text(a.event, "event"), actions, timeoutMs: seconds(a.timeout_s, DEFAULT_WHEN_TIMEOUT_S, "timeout_s") } };
			}
			default: {
				// A call of anything but an action is a saved skill, by keyword arguments only.
				if (!ACTION_ARGS[call.fn] && call.args.length === 0 && /^[a-z][a-z0-9_]*$/.test(call.fn)) {
					const args: Record<string, string | number | boolean> = {};
					for (const [key, value] of Object.entries(call.kwargs)) {
						if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new Error(`${call.fn} ${key} must be a string, number, True or False`);
						args[key] = value;
					}
					return { kind: "call", name: call.fn, args };
				}
				// A bare action: only overlays and answers stand alone.
				const action = stepAction(call);
				if (action.kind !== "overlay") return `${call.fn} must be inside a step`;
				return { kind: "act", actions: [action] };
			}
		}
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Where a checklist goes without x, y, and its line height. */
const CHECKLIST_AT = { x: 80, y: 160 };
const CHECKLIST_LINE = 44;

/**
 * The overlay marks a program has drawn, so each overlay action becomes the page's overlay frames:
 * overlay.text with the same id keeps the fields it omits, a checklist is one text mark per item
 * ("☐ item", "☑ item" once checked), and clear("all") clears every mark.
 */
export class Marks {
	#marks = new Map<string, Overlay>();
	#lists = new Map<string, { items: string[]; checked: Set<number>; x: number; y: number }>();

	/** The frames that show `op`, or the reason it cannot be shown. */
	apply(op: OverlayOp): Overlay[] {
		switch (op.op) {
			case "text": {
				const before = this.#marks.get(op.id);
				const prev = before?.shape === "text" ? before : undefined;
				const label = op.text ?? prev?.text;
				const x = op.x ?? prev?.x;
				const y = op.y ?? prev?.y;
				if (!label) throw new Error(`overlay.text ${op.id} needs text`);
				if (x === undefined || y === undefined) throw new Error(`overlay.text ${op.id} needs x, y`);
				const color = op.color ?? prev?.style?.color;
				const size = op.size ?? prev?.style?.size;
				return [this.#put({ id: op.id, shape: "text", x, y, text: label, ...style(color, size) })];
			}
			case "box":
				return [this.#put({ id: op.id, shape: "box", x: op.x, y: op.y, w: op.w, h: op.h, ...style(op.color) })];
			case "circle":
				return [this.#put({ id: op.id, shape: "circle", x: op.x, y: op.y, w: op.d, ...style(op.color) })];
			case "arrow":
				return [this.#put({ id: op.id, shape: "arrow", x: op.x1, y: op.y1, w: op.x2 - op.x1, h: op.y2 - op.y1, ...style(op.color) })];
			case "checklist": {
				const frames = this.#clear(op.id);
				const list = { items: op.items, checked: new Set<number>(), x: op.x ?? CHECKLIST_AT.x, y: op.y ?? CHECKLIST_AT.y };
				this.#lists.set(op.id, list);
				return [...frames, ...list.items.map((_, i) => this.#item(op.id, i))];
			}
			case "check": {
				const list = this.#lists.get(op.id);
				if (!list || op.index < 0 || op.index >= list.items.length) throw new Error(`no checklist ${op.id} item ${op.index}`);
				list.checked.add(op.index);
				return [this.#item(op.id, op.index)];
			}
			case "clear":
				return this.#clear(op.id);
		}
	}

	#item(id: string, i: number): Overlay {
		const list = this.#lists.get(id);
		if (!list) throw new Error(`no checklist ${id}`);
		const mark = list.checked.has(i) ? "☑" : "☐";
		return this.#put({ id: `${id}.${i}`, shape: "text", x: list.x, y: list.y + i * CHECKLIST_LINE, text: `${mark} ${list.items[i]}` });
	}

	#put(overlay: Overlay): Overlay {
		this.#marks.set(overlay.id, overlay);
		return overlay;
	}

	#clear(id: string): Overlay[] {
		const ids = id === "all" ? [...this.#marks.keys()] : this.#lists.has(id) ? [...this.#marks.keys()].filter(key => key.startsWith(`${id}.`)) : this.#marks.has(id) ? [id] : [];
		if (id === "all") this.#lists.clear();
		else this.#lists.delete(id);
		for (const key of ids) this.#marks.delete(key);
		return ids.map(key => ({ id: key, shape: "clear" }));
	}
}

function style(color?: string, size?: number): { style?: Overlay["style"] } {
	if (color === undefined && size === undefined) return {};
	return { style: { ...(color !== undefined ? { color } : {}), ...(size !== undefined ? { size } : {}) } };
}

/** The text item that tells the planner the wall clock, sent before each turn it hears. */
export function timeNow(now: Date): string {
	return `Time now: ${now.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export type ProgramEvent = { kind: "start" } | { kind: "statement"; src: string } | { kind: "end" };

const FENCE = "```";

/**
 * The planner's reply text, as it streams, cut into programs and their top-level statements. A
 * program is the text between a ``` fence line and the next; a statement is complete when its
 * parentheses close, so it runs without waiting for its newline. Prose outside the fences and
 * comments inside them are dropped.
 */
export class ProgramStream {
	#buf = "";
	#inProgram = false;
	/** Inside a prose line, or a comment: skip to its newline. */
	#skipLine = false;
	#stmt = "";
	#depth = 0;
	#quote = "";
	#escaped = false;

	feed(delta: string): ProgramEvent[] {
		this.#buf += delta;
		const events: ProgramEvent[] = [];
		while (this.#buf) {
			if (this.#skipLine) {
				const newline = this.#buf.indexOf("\n");
				this.#buf = newline < 0 ? "" : this.#buf.slice(newline + 1);
				if (newline >= 0) this.#skipLine = false;
				continue;
			}
			if (!this.#stmt) {
				const rest = this.#buf.replace(/^\s+/, "");
				if (rest !== this.#buf) {
					this.#buf = rest;
					continue;
				}
				if (rest.startsWith(FENCE)) {
					const newline = rest.indexOf("\n");
					// A closing fence may end the reply without a newline.
					if (newline < 0 && !(this.#inProgram && rest === FENCE)) break;
					this.#buf = newline < 0 ? "" : rest.slice(newline + 1);
					this.#inProgram = !this.#inProgram;
					events.push({ kind: this.#inProgram ? "start" : "end" });
					continue;
				}
				// A fence still arriving.
				if (FENCE.startsWith(rest)) break;
				if (!this.#inProgram || rest.startsWith("#")) {
					this.#skipLine = true;
					continue;
				}
			}
			const statement = this.#take();
			if (statement !== undefined) events.push({ kind: "statement", src: statement });
		}
		return events;
	}

	/** Moves the buffer into the statement until its parentheses close; the statement then, else undefined. */
	#take(): string | undefined {
		let i = 0;
		for (; i < this.#buf.length; i++) {
			const char = this.#buf[i];
			this.#stmt += char;
			if (this.#quote) {
				if (this.#escaped) this.#escaped = false;
				else if (char === "\\") this.#escaped = true;
				else if (char === this.#quote) this.#quote = "";
			} else if (char === '"' || char === "'") this.#quote = char;
			else if (char === "(") this.#depth += 1;
			else if (char === ")" && this.#depth > 0) {
				this.#depth -= 1;
				if (this.#depth === 0) {
					this.#buf = this.#buf.slice(i + 1);
					const statement = this.#stmt;
					this.#stmt = "";
					return statement;
				}
			} else if (char === "\n" && this.#depth === 0) {
				// A line that never opened a call: not a statement.
				this.#buf = this.#buf.slice(i + 1);
				this.#stmt = "";
				return undefined;
			}
		}
		this.#buf = "";
		return undefined;
	}
}
