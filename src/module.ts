/**
 * ⚡ Fast mode's modules. Everything fast mode does is a module: an arming condition (a yes/no
 * Sense question about what the caller says) and the code that does the task. Sense arms the call's
 * modules continuously (front-door.ts); when one's condition is true the extension runs its code on
 * the shown screen (module-runner.ts: DOM and CDP first, Dexter for pixel gestures).
 *
 * Escalation is itself a module (origin `escalation`): its condition is "the caller asked for
 * something to be done"; when it fires and no other module covers the request, the voice agent is
 * asked (voice in, text out, {@link FAST_CONTRACT}) to write a new module. The reply joins the live Sense
 * app and runs at once. Skills (skills.ts) only add guidance to the voice agent's writing; they never
 * run a task.
 */

/** Where a module came from: the extension's own, the escalation, or written by the voice agent. */
export type ModuleOrigin = "builtin" | "escalation" | "written";

export interface Module {
	/** snake_case; unique in the call's Sense app. */
	name: string;
	/** The arming condition: one yes/no question about the caller's words (or the screen), asked of Sense continuously. */
	when: string;
	/** The task: the body of an async JavaScript function (module-runner.ts's helpers). The escalation module has none. */
	code: string;
	origin: ModuleOrigin;
}

/** The longest module code the voice agent may write. */
export const MAX_CODE_CHARS = 4_000;
/** Written modules one call keeps; the oldest is dropped past this (Sense asks every question each wave). */
export const MAX_WRITTEN = 12;

const NAME = /^[a-z][a-z0-9_]{0,40}$/;

/** The name of a module's question in a Sense wave. */
export function questionKey(name: string): string {
	return `m_${name}`;
}

/** The question Sense answers for a module's condition. */
export function questionText(module: Module): string {
	return `Right now, in the words the user is saying: ${module.when.replace(/\s+/g, " ").trim()} Answer true only for exactly this request, false for any other request and while the user is silent.`;
}

/** The first balanced `{...}` object in `text` (the voice agent may put a line of words before it), or undefined. */
export function firstJsonObject(text: string): string | undefined {
	const start = text.indexOf("{");
	if (start < 0) return undefined;
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const char = text[i];
		if (inString) {
			if (char === "\\") i += 1;
			else if (char === '"') inString = false;
		} else if (char === '"') inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return undefined;
}

/** The module the voice agent wrote in `reply`, or why it is not one. */
export function parseModule(reply: string): Module | string {
	const json = firstJsonObject(reply);
	if (!json) return "the reply holds no JSON object";
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch (error) {
		return `the reply's JSON does not parse: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (typeof value !== "object" || value === null) return "the reply is not a JSON object";
	const { name, when, code } = value as Record<string, unknown>;
	if (typeof name !== "string" || !NAME.test(name)) return "name must be snake_case";
	if (typeof when !== "string" || !when.trim()) return "when must be a yes/no question";
	if (typeof code !== "string" || !code.trim()) return "code must be JavaScript";
	if (code.length > MAX_CODE_CHARS) return `code is longer than ${MAX_CODE_CHARS} characters`;
	return { name, when: when.trim(), code, origin: "written" };
}

/** The extension's own modules: the instant commands, and the escalation. */
export const BUILTINS: readonly Module[] = [
	{
		name: "scroll_down",
		when: "are they asking to scroll down, or to see more of the page below?",
		code: "await evaluate('window.scrollBy({ top: Math.round(window.innerHeight * 0.7) })')",
		origin: "builtin",
	},
	{
		name: "scroll_up",
		when: "are they asking to scroll up, or to see the part of the page above?",
		code: "await evaluate('window.scrollBy({ top: -Math.round(window.innerHeight * 0.7) })')",
		origin: "builtin",
	},
	{
		name: "go_back",
		when: "are they asking to go back to the previous page?",
		code: "await evaluate('history.back()')",
		origin: "builtin",
	},
	{
		name: "escalate",
		when: "are they asking for something to be done on the screen: opening a site, clicking, typing, searching, or any other task?",
		code: "",
		origin: "escalation",
	},
];

/** The call's Sense app: the modules Sense asks about, in the order of their arming. */
export class ModuleLibrary {
	#modules = new Map<string, Module>();
	#onChange: () => void;

	constructor(onChange: () => void) {
		this.#onChange = onChange;
		for (const module of BUILTINS) this.#modules.set(module.name, module);
	}

	get(name: string): Module | undefined {
		return this.#modules.get(name);
	}

	/** Every module Sense is asked about now. */
	list(): Module[] {
		return [...this.#modules.values()];
	}

	/** A written module joins the live Sense app (replacing one of its name); the oldest written one goes past {@link MAX_WRITTEN}. */
	add(module: Module): void {
		const existing = this.#modules.get(module.name);
		if (existing && existing.origin !== "written") throw new Error(`${module.name} is a built-in module`);
		this.#modules.delete(module.name);
		this.#modules.set(module.name, module);
		const written = this.list().filter(m => m.origin === "written");
		for (const old of written.slice(0, Math.max(0, written.length - MAX_WRITTEN))) this.#modules.delete(old.name);
		this.#onChange();
	}
}
