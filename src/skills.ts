/**
 * ⚡ Fast mode's program library. A task program that reaches done() with its last `until` confirmed
 * is saved as a skill (skill-store.ts): a name, one line about it, typed params, and the program's
 * statements with `{{param}}` where a value goes. Next time the planner calls it:
 *
 *   send_email(to="alex@example.com", subject="Lunch", body="Meet at noon.")
 *
 * A call is a top-level statement of keyword arguments only. {@link SkillLibrary.expand} turns it into
 * the skill's statements, which the executor runs inline as ordinary blocks of the same program: a later
 * program appends after them, cancel() stops what is left, and a program that calls a skill and then adds
 * steps is saved as a new skill whose body calls the old one, which is how skills grow. Nested calls are
 * depth-limited and cycle-checked.
 *
 * The planner is shown signatures with their one line ({@link SkillLibrary.promptSection}), the top few for
 * the screen it is on and the words the caller used; Sense picks by description (candidates).
 * {@link SkillMetrics} counts the tasks a skill served and the authoring time they saved.
 */
import { parseStatement, type Statement, type StepAction } from "./program";
import { AFTER_MS, type ArmContext, escapeLiteral, type Module, type ModuleDef, type ModuleParam, type ParamType, type ParamValue } from "./module";
import { type EscalationRequest, Escalator, LEARNING_SAY } from "./skill-escalation";
import { NAME_RE, parseModuleDef, RESERVED_NAMES, type SkillStore, signature, skillFolder } from "./skill-store";

export { escapeLiteral, signature };

/** Nested skill calls go this deep at most. */
export const MAX_SKILL_DEPTH = 4;
/** The skills the planner's prompt names, by default. */
export const PROMPT_SKILLS = 5;
/** A skill that failed this often and rarely worked is no longer offered. */
const GIVE_UP_FAILURES = 3;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const STOPWORDS: Record<string, true> = Object.fromEntries("the and for with that this from into then open click press type send make please just want you your can could would".split(" ").map(word => [word, true]));

// ---- the call grammar ----------------------------------------------------------------------

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0" };

/** A call's arguments: literals only. */
export interface CallLiterals {
	fn: string;
	args: ParamValue[];
	kwargs: Record<string, ParamValue | null>;
}

/** Reads `fn(a, b=1, c="x")`: calls of string, number, True/False and None literals; the reason when it is not one. */
export function parseCallLiterals(src: string): CallLiterals | string {
	let i = 0;
	const ws = () => {
		while (i < src.length && /\s/.test(src[i])) i += 1;
	};
	const literal = (): ParamValue | null | string => {
		ws();
		const char = src[i];
		if (char === '"' || char === "'") {
			i += 1;
			let out = "";
			while (i < src.length) {
				const next = src[i++];
				if (next === char) return out;
				if (next === "\\") {
					const escaped = src[i++] ?? "";
					out += ESCAPES[escaped] ?? escaped;
				} else out += next;
			}
			return "unterminated string";
		}
		const number = /^-?\d+(\.\d+)?/.exec(src.slice(i));
		if (number) {
			i += number[0].length;
			return Number(number[0]);
		}
		const word = /^[A-Za-z_]\w*/.exec(src.slice(i))?.[0];
		if (word === "True" || word === "False") {
			i += word.length;
			return word === "True";
		}
		if (word === "None") {
			i += word.length;
			return null;
		}
		return `expected a string, number, True, False or None at ${i}`;
	};
	ws();
	const fn = /^[A-Za-z_][\w.]*/.exec(src.slice(i))?.[0];
	if (!fn) return "not a call";
	i += fn.length;
	ws();
	if (src[i] !== "(") return "not a call";
	i += 1;
	const out: CallLiterals = { fn, args: [], kwargs: {} };
	for (;;) {
		ws();
		if (src[i] === ")") {
			i += 1;
			break;
		}
		const keyword = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(src.slice(i));
		if (keyword) i += keyword[0].length;
		const value = literal();
		if (typeof value === "string" && value.startsWith("expected ")) return value;
		if (typeof value === "string" && value === "unterminated string") return value;
		if (keyword) out.kwargs[keyword[1]] = value;
		else if (value === null) return "None is not an argument value";
		else out.args.push(value);
		ws();
		if (src[i] === ",") i += 1;
		else if (src[i] !== ")") return `expected , or ) at ${i}`;
	}
	ws();
	return i === src.length ? out : `unexpected text after the call at ${i}`;
}

/** A top-level call of a skill: its name and keyword arguments. */
export interface SkillCall {
	name: string;
	args: Record<string, ParamValue>;
}

/** The grammar's own statements are not skill calls. */
const BUILTIN: Record<string, true> = { step: true, repeat: true, when: true, cancel: true, done: true, answer: true, dexter: true };

/**
 * A statement read as a skill call: `name(key=value, ...)` where `name` is no word of the grammar and
 * has no dot. Undefined when it is some other statement; the reason when it is a call that cannot be one.
 */
export function parseSkillCall(src: string): SkillCall | string | undefined {
	const head = /^\s*([A-Za-z_][\w.]*)\s*\(/.exec(src)?.[1];
	if (!head || head.includes(".") || Object.hasOwn(BUILTIN, head) || Object.hasOwn(RESERVED_NAMES, head)) return undefined;
	const call = parseCallLiterals(src);
	if (typeof call === "string") return call;
	if (call.args.length) return `${head} takes keyword arguments only, like ${head}(name=value)`;
	const args: Record<string, ParamValue> = {};
	for (const [key, value] of Object.entries(call.kwargs)) if (value !== null) args[key] = value;
	return { name: head, args };
}

/**
 * Replaces each `{{param}}` in a statement with its value: inside a string literal as escaped text,
 * outside one as a literal of its own type. Throws on a placeholder with no value.
 */
export function fillTemplate(src: string, values: Record<string, ParamValue>): string {
	let out = "";
	let quote = "";
	for (let i = 0; i < src.length; i++) {
		const char = src[i];
		if (src.startsWith("{{", i)) {
			const end = src.indexOf("}}", i);
			if (end < 0) throw new Error("a {{ has no }}");
			const name = src.slice(i + 2, end).trim();
			if (!Object.hasOwn(values, name)) throw new Error(`no value for {{${name}}}`);
			const value = values[name];
			if (quote) out += escapeLiteral(typeof value === "boolean" ? (value ? "True" : "False") : String(value), quote);
			else if (typeof value === "string") out += `"${escapeLiteral(value, '"')}"`;
			else if (typeof value === "boolean") out += value ? "True" : "False";
			else out += String(value);
			i = end + 1;
			continue;
		}
		out += char;
		if (quote) {
			if (char === "\\") out += src[++i] ?? "";
			else if (char === quote) quote = "";
		} else if (char === '"' || char === "'") quote = char;
	}
	return out;
}

/** The values a call binds to a skill's params, with defaults; the reason when it does not fit. */
function bindParams(skill: ModuleDef, args: Record<string, ParamValue>): Record<string, ParamValue> | string {
	const values: Record<string, ParamValue> = {};
	for (const key of Object.keys(args)) if (!skill.params.some(param => param.name === key)) return `${skill.name} takes no ${key}; it takes ${signature(skill)}`;
	for (const param of skill.params) {
		const given = args[param.name];
		if (given === undefined) {
			if (param.default === undefined) return `${skill.name} needs ${param.name}: ${signature(skill)}`;
			values[param.name] = param.default;
			continue;
		}
		const coerced = coerce(given, param.type);
		if (coerced === undefined) return `${skill.name}: ${param.name} must be a ${param.type}`;
		values[param.name] = coerced;
	}
	return values;
}

/** A value in a param's type: the planner may write 3 for "3" or True for "True". */
function coerce(value: ParamValue, type: ParamType): ParamValue | undefined {
	if (typeof value === type) return value;
	if (type === "string") return String(value);
	if (type === "number" && typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
	if (type === "boolean" && typeof value === "string" && (value === "True" || value === "False")) return value === "True";
	return undefined;
}

// ---- expansion -----------------------------------------------------------------------------

/** One statement a skill call expands to, and the skill whose body it came from. */
export interface ExpandedStatement {
	src: string;
	skill: string;
}

export type Expansion = { statements: ExpandedStatement[]; used: string[] } | { error: string };

/** Where the caller is and what they asked: skills are ranked for it. */
export interface SkillContext {
	/** The shared tab's URL, when a browser is shared. */
	url?: string;
	/** The host (derived from `url` when absent) or the native app's name. */
	app?: string;
	/** The caller's words, when there is a transcript. */
	utterance?: string;
}

/** What the shared browser tab shows now: its URL. Nothing when there is no tab or it will not say. */
export async function shownContext(tab: { send(method: string, params: Record<string, unknown>): Promise<unknown> } | undefined): Promise<SkillContext> {
	if (!tab) return {};
	try {
		const { result } = (await tab.send("Runtime.evaluate", { expression: "location.href", returnByValue: true })) as { result: { value?: unknown } };
		return typeof result.value === "string" && /^https?:/.test(result.value) ? { url: result.value } : {};
	} catch {
		return {};
	}
}

function hostOf(ctx: SkillContext): string | undefined {
	if (ctx.app) return ctx.app.toLowerCase();
	if (!ctx.url) return undefined;
	try {
		return new URL(/^[a-z]+:\/\//i.test(ctx.url) ? ctx.url : `https://${ctx.url}`).hostname.replace(/^www\./, "").toLowerCase();
	} catch {
		return undefined;
	}
}

/** Whether a skill's app applies on this screen; a skill with no app applies anywhere. */
function inScope(skill: ModuleDef, ctx: SkillContext): boolean {
	if (!skill.app) return true;
	const host = hostOf(ctx);
	const app = skill.app.toLowerCase();
	return host !== undefined && (host === app || host.endsWith(`.${app}`));
}

function words(text: string): string[] {
	return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= 3 && !Object.hasOwn(STOPWORDS, word)))];
}

/** A statement's actions, whatever its kind. */
function actionsOf(statement: Statement): StepAction[] {
	if (statement.kind === "step" || statement.kind === "repeat" || statement.kind === "when") return statement.step.actions;
	if (statement.kind === "act") return statement.actions;
	return [];
}

/** The name a step, repeat or when carries, if the statement is one. */
function stepName(statement: Statement): string | undefined {
	return statement.kind === "step" || statement.kind === "repeat" || statement.kind === "when" ? statement.step.name : undefined;
}

const SAMPLE: Record<ParamType, ParamValue> = { string: "x", number: 1, boolean: true };

export interface SkillLibraryOptions {
	/** Modules that live in code (the front door's instant commands), called, ranked and armed with the stored ones; a stored skill of the same name is ignored. Throws when one is not a valid module. */
	builtins?: ModuleDef[];
	/** Asked to get the local agent to write a skill (see skill-escalation.ts); without it nothing escalates and `learn` says so. */
	onEscalate?: (request: EscalationRequest) => void;
	now?: () => number;
	log?: (line: string) => void;
}

export class SkillLibrary {
	readonly metrics = new SkillMetrics();
	#now: () => number;
	#log: (line: string) => void;
	/** Modules and skills that finished a program, newest first. */
	#recent: { name: string; atMs: number }[] = [];
	#builtins: ModuleDef[];
	#checked = new WeakSet<string[]>();
	#reported = new WeakSet<string[]>();
	#taskListeners = new Set<(task: TaskRecord) => void>();
	#onEscalate: ((request: EscalationRequest) => void) | undefined;
	/** Decides when the local agent is asked for a skill. */
	readonly escalator: Escalator;

	constructor(
		readonly store: SkillStore,
		o: SkillLibraryOptions = {},
	) {
		this.#builtins = (o.builtins ?? []).map(def => {
			const checked = parseModuleDef(def);
			if (typeof checked === "string") throw new Error(`builtin module ${def.name}: ${checked}`);
			return checked;
		});
		this.#now = o.now ?? Date.now;
		this.#log = o.log ?? (() => {});
		this.#onEscalate = o.onEscalate;
		this.escalator = new Escalator(this.#now);
	}

	/** The statements a call runs, or why it cannot: no such skill, a bad argument, a cycle, too deep. */
	expand(name: string, args: Record<string, ParamValue>): Expansion {
		const skills = this.#byName();
		const statements: ExpandedStatement[] = [];
		const used: string[] = [];
		const error = this.#expand(skills, name, args, [], statements, used);
		return error === undefined ? { statements, used } : { error };
	}

	#expand(skills: Map<string, Module>, name: string, args: Record<string, ParamValue>, stack: string[], out: ExpandedStatement[], used: string[]): string | undefined {
		const skill = skills.get(name);
		if (!skill) return `no skill named ${name}`;
		if (stack.includes(name)) return `skill ${name} calls itself (${[...stack, name].join(" -> ")})`;
		if (stack.length >= MAX_SKILL_DEPTH) return `skills nest more than ${MAX_SKILL_DEPTH} deep at ${name}`;
		const values = bindParams(skill, args);
		if (typeof values === "string") return values;
		if (!used.includes(name)) used.push(name);
		for (const line of skill.body) {
			let src: string;
			try {
				src = fillTemplate(line, values);
			} catch (error) {
				return `skill ${name}: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (/^\s*(done|cancel)\s*\(/.test(src)) return `skill ${name} has a ${src.trim().slice(0, 6)} line: the caller's program ends or cancels, not a skill`;
			const call = parseSkillCall(src);
			if (typeof call === "string") return `skill ${name}: ${call}`;
			if (call) {
				const inner = this.#expand(skills, call.name, call.args, [...stack, name], out, used);
				if (inner !== undefined) return inner;
			} else out.push({ src, skill: name });
		}
		return undefined;
	}

	/**
	 * A skill's reason to be refused, else undefined: its body must parse once its params hold sample
	 * values, hold no done() or cancel(), and call only skills that exist (no cycles). For skills written by omp.
	 */
	check(def: ModuleDef): string | undefined {
		const values: Record<string, ParamValue> = {};
		for (const param of def.params) values[param.name] = param.default ?? SAMPLE[param.type];
		const skills = this.#byName();
		skills.set(def.name, { ...def, successes: 0, failures: 0, lastUsedMs: 0 });
		const out: ExpandedStatement[] = [];
		const problem = this.#expand(skills, def.name, values, [], out, []);
		if (problem !== undefined) return problem;
		for (const { src } of out) {
			const statement = parseStatement(src);
			if (typeof statement === "string") return `\`${src.slice(0, 60)}\` does not parse: ${statement}`;
		}
		return undefined;
	}

	/** Skills for this screen and these words, best first: at most `k`. */
	rank(ctx: SkillContext, k = PROMPT_SKILLS): Module[] {
		const asked = ctx.utterance ? words(ctx.utterance) : [];
		const now = this.#now();
		const scored: { skill: Module; score: number }[] = [];
		for (const skill of this.skills()) {
			if (!inScope(skill, ctx)) continue;
			const tries = skill.successes + skill.failures;
			const reliability = (skill.successes + 1) / (tries + 2);
			if (skill.failures >= GIVE_UP_FAILURES && reliability < 0.3) continue;
			let score = reliability + (skill.lastUsedMs ? 0.5 * Math.exp(-(now - skill.lastUsedMs) / WEEK_MS) : 0);
			if (skill.app) score += 3;
			if (skill.url && ctx.url?.startsWith(skill.url)) score += 1;
			if (asked.length) {
				const have = new Set(words(`${skill.name.replaceAll("_", " ")} ${skill.description}`));
				score += Math.min(4, asked.filter(word => have.has(word)).length) * 2;
			}
			scored.push({ skill, score });
		}
		return scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name)).slice(0, k).map(item => item.skill);
	}

	/** The modules whose question is worth asking now, for the front door's arming loop ({@link ModuleRegistry}). */
	armed(ctx: ArmContext, max = 8): Module[] {
		const nowMs = this.#now();
		const armed: { module: Module; score: number }[] = [];
		for (const module of this.skills()) {
			if (!module.question) continue;
			const tries = module.successes + module.failures;
			const reliability = (module.successes + 1) / (tries + 2);
			if (module.failures >= GIVE_UP_FAILURES && reliability < 0.3) continue;
			if (!module.arm?.always) {
				if (!inScope(module, ctx) || (module.url && !ctx.url?.startsWith(module.url))) continue;
				const after = module.arm?.after;
				if (after && !this.#recent.some(item => nowMs - item.atMs <= AFTER_MS && (after.includes("*") || after.includes(item.name)))) continue;
			}
			armed.push({ module, score: reliability + (module.app ? 3 : 0) + (module.arm?.always ? 1 : 0) });
		}
		return armed.sort((a, b) => b.score - a.score || a.module.name.localeCompare(b.module.name)).slice(0, max).map(item => item.module);
	}

	/** @internal A program that used or became these modules finished: what "after" arms on. */
	ranLately(names: string[]): void {
		const atMs = this.#now();
		this.#recent = [...names.map(name => ({ name, atMs })), ...this.#recent].slice(0, 16);
	}

	/** What the planner is told of the skills it can call; empty when there are none. Signatures with their one line. */
	promptSection(ctx: SkillContext, k = PROMPT_SKILLS): string {
		const skills = this.rank(ctx, k);
		if (skills.length === 0) return "";
		return [
			"Saved skills for this screen. When one does what the caller asked, your whole program is its call and done(), with no steps written out: it runs as ordinary steps, so you may add steps after it or cancel() it. Write the steps yourself only when none of them does the task:",
			...skills.map(skill => `- ${signature(skill)}${skill.description ? ` — ${skill.description}` : ""}`),
		].join("\n");
	}

	/** The skills Sense chooses among for this screen and these words: names and descriptions. */
	candidates(ctx: SkillContext, k = 8): { name: string; description: string }[] {
		return this.rank(ctx, k).map(skill => ({ name: skill.name, description: skill.description }));
	}

	/** Starts the log of one program: the executor feeds it the program's statements and its end. */
	begin(ctx: SkillContext = {}): ProgramLog {
		return new ProgramLog(this, ctx, this.#now, this.#log);
	}

	/** @internal */
	skills(): Module[] {
		return [...this.#builtins.map(def => ({ ...def, ...this.store.statsOf(def.name) })), ...this.#stored().filter(skill => this.#usable(skill))];
	}

	/** Every skill by name, usable or not: a call to a broken one says what is wrong with it. */
	#byName(): Map<string, Module> {
		return new Map([...this.#builtins.map(def => ({ ...def, ...this.store.statsOf(def.name) })), ...this.#stored()].map(skill => [skill.name, skill]));
	}

	/** Stored skills, saved by this library or written by someone else, without the built-ins' names. */
	#stored(): Module[] {
		return this.store.list().filter(skill => !this.#builtins.some(def => def.name === skill.name));
	}

	/** A skill omp or a person wrote is used only once its program checks out; the reason is reported once. */
	#usable(skill: Module): boolean {
		if (skill.origin === "recorded" || this.#checked.has(skill.body)) return true;
		const problem = this.check(skill);
		if (problem === undefined) {
			this.#checked.add(skill.body);
			return true;
		}
		if (!this.#reported.has(skill.body)) {
			this.#reported.add(skill.body);
			this.#log(`[skills] ${skill.name} not used: ${problem}`);
		}
		return false;
	}

	/** What a writer of a skill folder needs to know: it is ready to call (its signature), or everything wrong with it. */
	inspect(name: string): string {
		const folder = this.store.problems()[skillFolder(name)];
		if (folder) return `${skillFolder(name)}: ${folder}`;
		const skill = this.store.get(name);
		if (!skill) return `no skill folder ${skillFolder(name)} in ${this.store.dir}`;
		return this.check(skill) ?? `ok: ${signature(skill)}`;
	}

	/** The saved skills' programs by name, to see later which were written or changed. */
	snapshot(): Map<string, string> {
		return new Map(this.#stored().map(skill => [skill.name, JSON.stringify([skill.params, skill.body])]));
	}

	/** Signatures of the skills that are new or changed since `before`. */
	changedSince(before: Map<string, string>): string[] {
		const now = this.snapshot();
		return this.skills().filter(skill => now.has(skill.name) && before.get(skill.name) !== now.get(skill.name)).map(skill => signature(skill));
	}

	/** Calls `listener` whenever a program ends. */
	onTask(listener: (task: TaskRecord) => void): () => void {
		this.#taskListeners.add(listener);
		return () => this.#taskListeners.delete(listener);
	}

	/** @internal A program ended: counted, told to listeners. */
	ended(task: TaskRecord): void {
		this.metrics.add(task);
		for (const listener of this.#taskListeners) listener(task);
	}

	/** @internal Asks the local agent for a skill, unless one is already being written or nothing is listening. */
	escalate(request: EscalationRequest | undefined): boolean {
		if (!request) return false;
		if (!this.#onEscalate) {
			this.escalator.finish();
			return false;
		}
		this.#log(`[skills] asking the local agent: ${request.kind}: ${request.task}`);
		this.#onEscalate(request);
		return true;
	}
}

// ---- recording -----------------------------------------------------------------------------

/** What happened to one program, for the metrics. */
export interface TaskRecord {
	atMs: number;
	/** Served by at least one saved skill, or written fresh. */
	source: "cached" | "fresh";
	ok: boolean;
	skills: string[];
	/** The program's first line to its last, as the planner streamed it. */
	authoringMs: number;
	/** What the skills' own fresh writing took when they were recorded; absent when one is unknown. */
	baselineMs?: number;
	/** Writing the call statements. */
	callMs?: number;
	/** The step that stopped the program, and why. */
	failedStep?: string;
	why?: string;
	/** baselineMs - callMs. */
	savedMs?: number;
}

/** How a program ended: what was saved, which skills it reused. */
export interface Finished {
	saved?: string;
	task: TaskRecord;
}

/** One program, from its first statement to its end. */
export class ProgramLog {
	#statements: { src: string; tMs: number }[] = [];
	#startMs: number;
	#used: string[] = [];
	/** Step name -> the skill whose body wrote it. */
	#owners = new Map<string, string>();
	#ended = false;
	/** The planner asked for a skill: this program is not one to save. */
	#escalated = false;

	/** @internal Made by {@link SkillLibrary.begin}. */
	constructor(
		private readonly lib: SkillLibrary,
		private readonly ctx: SkillContext,
		private readonly now: () => number,
		private readonly log: (line: string) => void,
	) {
		this.#startMs = now();
	}

	/** One statement of the program, as the planner wrote it. */
	statement(src: string): void {
		this.#statements.push({ src, tMs: this.now() });
	}

	/** A call's statements, remembering which skill wrote each step. `learn(task=)` asks the local agent for a skill and says so. */
	expand(name: string, args: Record<string, ParamValue>): Expansion {
		if (name === "learn") {
			const task = args.task;
			if (typeof task !== "string" || !task.trim()) return { error: 'learn needs a task: learn(task="what the caller wants")' };
			this.#escalated = true;
			const asked = this.lib.escalate(this.lib.escalator.cannot(task.trim(), this.#statements.map(item => item.src), this.ctx));
			return { statements: [{ src: `answer("${escapeLiteral(asked ? LEARNING_SAY : "I can't learn that here.", '"')}")`, skill: "learn" }], used: [] };
		}
		const expansion = this.lib.expand(name, args);
		if ("error" in expansion) return expansion;
		for (const skill of expansion.used) if (!this.#used.includes(skill)) this.#used.push(skill);
		for (const { src, skill } of expansion.statements) {
			const parsed = parseStatement(src);
			const step = typeof parsed === "string" ? undefined : stepName(parsed);
			if (step !== undefined) this.#owners.set(step, skill);
		}
		return expansion;
	}

	/** A step stopped the program. The skill that wrote it counts one failure; fresh steps blame no one. */
	fail(step: string, why = ""): TaskRecord | undefined {
		if (this.#ended) return undefined;
		this.#ended = true;
		const owner = this.#owners.get(step);
		if (owner) this.lib.store.record(owner, false, this.now());
		const task = { ...this.#task(false), failedStep: step, ...(why ? { why } : {}) };
		this.lib.ended(task);
		this.lib.store.appendMetric({ ...task, blamed: owner });
		// The same step failing twice asks the local agent for a skill.
		if (!this.#escalated) this.lib.escalate(this.lib.escalator.failed(step, why, this.#statements.map(item => item.src), this.ctx, owner));
		return task;
	}

	/** The program reached done() with its end state confirmed: counts the skills it called and saves it. */
	finish(): Finished | undefined {
		if (this.#ended) return undefined;
		this.#ended = true;
		// A call the executor never expanded (a replay in a test, say) still counts for its skills.
		for (const call of this.#calls()) this.expand(call.name, call.args);
		const now = this.now();
		for (const skill of this.#used) this.lib.store.record(skill, true, now);
		const task = this.#task(true);
		const saved = this.#escalated || this.#statements.some(item => /^\s*learn\s*\(/.test(item.src)) ? undefined : this.#save();
		this.lib.ranLately([...this.#used, ...(saved ? [saved] : [])]);
		this.lib.ended(task);
		this.lib.store.appendMetric({ ...task, saved });
		return { ...(saved ? { saved } : {}), task };
	}

	#task(ok: boolean): TaskRecord {
		const last = this.#statements.at(-1)?.tMs ?? this.#startMs;
		const authoringMs = last - this.#startMs;
		const calls = this.#calls();
		const task: TaskRecord = { atMs: this.now(), source: this.#used.length || calls.length ? "cached" : "fresh", ok, skills: [...this.#used], authoringMs };
		if (task.source === "cached") {
			const known = this.lib.skills();
			const baselines = calls.map(call => known.find(skill => skill.name === call.name)?.authoredMs);
			if (calls.length && baselines.every(ms => ms !== undefined)) {
				task.baselineMs = baselines.reduce<number>((sum, ms) => sum + (ms ?? 0), 0);
				task.callMs = calls.reduce((sum, call) => sum + call.writeMs, 0);
				task.savedMs = task.baselineMs - task.callMs;
			}
		}
		return task;
	}

	/** The top-level calls, with how long the planner took to write each. */
	#calls(): { name: string; args: Record<string, ParamValue>; writeMs: number }[] {
		const calls: { name: string; args: Record<string, ParamValue>; writeMs: number }[] = [];
		let before = this.#startMs;
		for (const { src, tMs } of this.#statements) {
			const call = parseSkillCall(src);
			if (call && typeof call !== "string" && call.name !== "learn") calls.push({ name: call.name, args: call.args, writeMs: tMs - before });
			before = tMs;
		}
		return calls;
	}

	/** Saves the program as a skill unless it only reuses one or is one already saved. The name saved, if any. */
	#save(): string | undefined {
		const meta = this.#doneMeta();
		const srcs = this.#statements.map(item => item.src).filter(src => {
			const call = parseCallLiterals(src);
			return typeof call === "string" || (call.fn !== "done" && call.fn !== "cancel");
		});
		if (srcs.length === 0) return undefined;
		// Only a call: the skill is reused as it is.
		const first = parseSkillCall(srcs[0]);
		if (srcs.length === 1 && first && typeof first !== "string") return undefined;
		const parsed: ParsedLine[] = [];
		for (const src of srcs) {
			const call = parseSkillCall(src);
			if (typeof call === "string") return undefined;
			if (call) {
				parsed.push({ src, call });
				continue;
			}
			const statement = parseStatement(src);
			if (typeof statement === "string") return undefined;
			parsed.push({ src, statement });
		}
		// A program that only labels the screen has nothing to repeat.
		const acts = parsed.some(line => "call" in line || actionsOf(line.statement).some(action => action.kind !== "overlay") || (line.statement.kind === "step" && line.statement.step.actions.length === 0));
		if (!acts) return undefined;
		const { body, params } = templatize(parsed);
		const known = this.lib.skills();
		const same = known.find(skill => skill.body.length === body.length && skill.body.every((line, i) => line === body[i]));
		if (same) {
			// The program is a skill already: its use counts for it.
			if (!this.#used.includes(same.name)) this.lib.store.record(same.name, true, this.now());
			return undefined;
		}
		const host = hostOf(this.ctx);
		const navigated = parsed.flatMap(line => ("statement" in line ? actionsOf(line.statement) : [])).find(action => action.kind === "browser.go");
		const app = host ?? (navigated?.kind === "browser.go" ? hostOf({ url: navigated.url }) : undefined);
		const names = new Set(known.map(skill => skill.name));
		const name = uniqueName(meta.name && NAME_RE.test(meta.name) && !Object.hasOwn(RESERVED_NAMES, meta.name) ? meta.name : derivedName(app, parsed), names);
		const def: ModuleDef = {
			name,
			description: meta.about ?? derivedDescription(app, parsed),
			params,
			body,
			...(app ? { app } : {}),
			...(this.ctx.url ? { url: this.ctx.url.split(/[?#]/)[0] } : {}),
			...(meta.ask ? { question: { kind: "noul" as const, instructions: meta.ask } } : {}),
			origin: "recorded",
			createdMs: this.now(),
			authoredMs: (this.#statements.at(-1)?.tMs ?? this.#startMs) - this.#startMs,
		};
		// A question that cannot fire the module (a param with no default) is dropped; the skill is still saved.
		if (def.question) {
			const refused = parseModuleDef(def);
			if (typeof refused === "string") {
				this.log(`[skills] ${name}: its question was dropped: ${refused}`);
				delete def.question;
			}
		}
		const problem = this.lib.check(def) ?? this.lib.store.save(def);
		if (problem) {
			this.log(`[skills] ${name} not saved: ${problem}`);
			return undefined;
		}
		this.lib.store.record(name, true, this.now());
		this.log(`[skills] saved ${signature(def)}`);
		return name;
	}

	/** The `done(skill="name", about="what it does")` the planner may close a program with. */
	#doneMeta(): { name?: string; about?: string; ask?: string } {
		for (const { src } of this.#statements.slice().reverse()) {
			const call = parseCallLiterals(src);
			if (typeof call === "string" || call.fn !== "done") continue;
			const name = call.kwargs.skill ?? call.args[0];
			const about = call.kwargs.about ?? call.args[1];
			const oneLine = (text: unknown) => (typeof text === "string" && text.trim() && !text.includes("\n") ? text.trim() : undefined);
			return { ...(typeof name === "string" ? { name } : {}), ...(oneLine(about) ? { about: oneLine(about) } : {}), ...(oneLine(call.kwargs.ask) ? { ask: oneLine(call.kwargs.ask) } : {}) };
		}
		return {};
	}
}

/** One statement of a finished program: a skill call, or a parsed statement of the grammar. */
type ParsedLine = { src: string; call: SkillCall } | { src: string; statement: Statement };

// ---- turning a finished program into a template -----------------------------------------------

interface Candidate {
	param: ModuleParam;
	/** The value as the program held it. */
	value: ParamValue;
	uses: number;
}

function slug(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** The values a statement types, fills or opens: what changes from one run of the task to the next. */
function inputsOf(statement: Statement): { base: string; value: string }[] {
	return actionsOf(statement).flatMap(action => {
		if (action.kind === "dom.fill") return [{ base: slug(action.name) || "text", value: action.text }];
		if (action.kind === "keys.type") return [{ base: "text", value: action.text }];
		if (action.kind === "browser.go") return [{ base: "url", value: action.url }];
		return [];
	});
}

/** Words of the program itself: a value equal to one is not an input. */
function structuralWords(lines: ParsedLine[]): Set<string> {
	const out = new Set<string>();
	for (const line of lines) {
		if (!("statement" in line)) continue;
		const name = stepName(line.statement);
		if (name) out.add(name);
		for (const action of actionsOf(line.statement)) {
			if (action.kind === "dom.click" || action.kind === "dom.fill" || action.kind === "dom.format") {
				out.add(action.role);
				out.add(action.name);
			} else if (action.kind === "keys.press") out.add(action.key);
		}
	}
	return out;
}

/**
 * The program as a template: every dom.fill and keys.type text and browser.go url, and every argument
 * of a skill call, becomes a param whose default is the value it had, and the same value inside a
 * step's `until` becomes the placeholder too. A template that does not give the program back when its
 * params take their defaults is dropped for the literal program, so a saved skill always replays what ran.
 */
function templatize(lines: ParsedLine[]): { body: string[]; params: ModuleParam[] } {
	const literal = lines.map(line => line.src.trim());
	const structural = structuralWords(lines);
	const candidates = new Map<string, Candidate>();
	const taken = new Set<string>();
	const add = (base: string, value: ParamValue) => {
		if (typeof value === "string" && (!value || value.includes("{{") || structural.has(value))) return;
		const key = `${typeof value}:${value}`;
		if (candidates.has(key)) return;
		let name = NAME_RE.test(base) && !Object.hasOwn(RESERVED_NAMES, base) ? base : "value";
		for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 40)}_${n}`;
		taken.add(name);
		candidates.set(key, { param: { name, type: typeof value === "string" ? "string" : typeof value === "number" ? "number" : "boolean", default: value }, value, uses: 0 });
	};
	for (const line of lines) {
		if ("call" in line) for (const [key, value] of Object.entries(line.call.args)) add(slug(key), value);
		else for (const input of inputsOf(line.statement)) add(input.base, input.value);
	}
	if (candidates.size === 0) return { body: literal, params: [] };

	const body = lines.map((line, i) => {
		if ("call" in line) {
			const args = Object.entries(line.call.args).map(([key, value]) => {
				const found = candidates.get(`${typeof value}:${value}`);
				if (!found) return `${key}=${typeof value === "string" ? `"${escapeLiteral(value, '"')}"` : value === true ? "True" : value === false ? "False" : String(value)}`;
				found.uses += 1;
				return `${key}=${typeof value === "string" ? `"{{${found.param.name}}}"` : `{{${found.param.name}}}`}`;
			});
			return `${line.call.name}(${args.join(", ")})`;
		}
		let src = literal[i];
		const until = line.statement.kind === "step" || line.statement.kind === "repeat" || line.statement.kind === "when" ? line.statement.step.until : undefined;
		for (const { param, value } of candidates.values()) {
			if (typeof value !== "string") continue;
			for (const quote of ['"', "'"]) {
				const exact = `${quote}${escapeLiteral(value, quote)}${quote}`;
				if (src.includes(exact)) {
					src = src.replaceAll(exact, `${quote}{{${param.name}}}${quote}`);
					candidates.get(`string:${value}`)!.uses += 1;
				}
			}
		}
		if (until) {
			// One pass over the question with the longest values first, so a value that is part of another ("Lunch at noon" in "Lunch at noon.") does not split it.
			for (const quote of ['"', "'"]) {
				const asked = `${quote}${escapeLiteral(until, quote)}${quote}`;
				const at = src.indexOf(asked);
				const inside = new Map<string, Candidate>();
				for (const candidate of candidates.values()) if (typeof candidate.value === "string" && candidate.value.length >= 3) inside.set(escapeLiteral(candidate.value, quote), candidate);
				if (at < 0 || inside.size === 0) continue;
				const pattern = new RegExp([...inside.keys()].sort((a, b) => b.length - a.length).map(key => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
				const templated = asked.replace(pattern, hit => {
					const candidate = inside.get(hit)!;
					candidate.uses += 1;
					return `{{${candidate.param.name}}}`;
				});
				src = src.slice(0, at) + templated + src.slice(at + asked.length);
			}
		}
		return src;
	});

	const params = [...candidates.values()].filter(c => c.uses > 0).map(c => c.param);
	const defaults = Object.fromEntries(params.map(param => [param.name, param.default as ParamValue]));
	try {
		const faithful = body.every((template, i) => {
			const filled = fillTemplate(template, defaults);
			const was = lines[i];
			if ("call" in was) {
				const now = parseSkillCall(filled);
				return typeof now === "object" && JSON.stringify(now) === JSON.stringify(was.call);
			}
			return JSON.stringify(parseStatement(filled)) === JSON.stringify(was.statement);
		});
		if (faithful) return { body, params };
	} catch {
		// Falls through to the literal program.
	}
	return { body: literal, params: [] };
}

function derivedName(app: string | undefined, lines: ParsedLine[]): string {
	const steps = lines.flatMap(line => ("statement" in line ? [stepName(line.statement)] : [line.call.name])).filter((name): name is string => Boolean(name));
	const base = [app ? slug(app) : "", ...steps.slice(0, 3).map(slug)].filter(Boolean).join("_").slice(0, 44).replace(/_+$/, "");
	return /^[a-z]/.test(base) ? base : `s_${base || "program"}`;
}

function uniqueName(base: string, taken: Set<string>): string {
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const name = `${base.slice(0, 44)}_${n}`;
		if (!taken.has(name)) return name;
	}
}

function derivedDescription(app: string | undefined, lines: ParsedLine[]): string {
	const steps = lines.flatMap(line => ("statement" in line ? [stepName(line.statement)] : [line.call.name])).filter(Boolean);
	return `Steps ${steps.join(", ")}${app ? ` on ${app}` : ""}`;
}

// ---- metrics -------------------------------------------------------------------------------

export interface MetricsSummary {
	/** Programs that reached done() confirmed. */
	tasks: number;
	/** Of those, the ones a saved skill served (it was called). */
	cached: number;
	/** cached / tasks; 0 with no tasks. */
	share: number;
	/** Cached programs that stopped on a failing step. */
	cachedFailed: number;
	/** Cached tasks whose skills all knew their fresh authoring time: the saved-time figures count only these. */
	measured: number;
	savedMsTotal: number;
	savedMsMean: number;
}

/** The share of tasks a cached skill served, and the authoring time it saved against writing a fresh program. */
export class SkillMetrics {
	#tasks: TaskRecord[] = [];

	add(task: TaskRecord): void {
		this.#tasks.push(task);
	}

	summary(): MetricsSummary {
		const confirmed = this.#tasks.filter(task => task.ok);
		const cached = confirmed.filter(task => task.source === "cached");
		const measured = cached.filter(task => task.savedMs !== undefined);
		const savedMsTotal = measured.reduce((sum, task) => sum + (task.savedMs ?? 0), 0);
		return {
			tasks: confirmed.length,
			cached: cached.length,
			share: confirmed.length ? cached.length / confirmed.length : 0,
			cachedFailed: this.#tasks.filter(task => !task.ok && task.source === "cached").length,
			measured: measured.length,
			savedMsTotal,
			savedMsMean: measured.length ? savedMsTotal / measured.length : 0,
		};
	}
}
