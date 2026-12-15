/**
 * ⚡ Fast mode's modules: the one type the front door (Sense app), the skill library and the executor share.
 *
 * A module is a task program with parameters (the program, `body`) and, optionally, the Sense question
 * that fires it (`question`) and when that question is worth asking (`arm`, `app`, `url`). The front door
 * arms the modules the screen and the last actions make likely, asks only their questions each wave,
 * and when one fires it feeds `callSource(name, args)` to the executor: no planner call. The planner
 * writes modules too (skills.ts records its finished programs; it can name the question with
 * `done(skill=, about=, ask=)`), and so does omp. A module with no `question` is a skill: the planner
 * calls it by name, Sense never fires it.
 *
 * On disk a module is one folder, `<home>/skills/<name>/` (skill-store.ts): SKILL.md, program.py,
 * params.json. Counts of its successes and failures stay on this machine.
 */
import type { ChoiceCriteria, NoulCriteria, QuestionKind, ScoreCriteria } from "@urun-sh/sense";

export type ParamType = "string" | "number" | "boolean";
export type ParamValue = string | number | boolean;

export interface ModuleParam {
	name: string;
	type: ParamType;
	/** Used when a call leaves the param out; without one the param is required. */
	default?: ParamValue;
}

/** Where a module came from: a finished program, the omp agent, a person, or the front door's built-ins. */
export type ModuleOrigin = "recorded" | "omp" | "hand" | "builtin";

/** What Sense is asked to fire a module, and the answer that fires it. The shape of `new Question(...)` in @urun-sh/sense. */
export interface ModuleQuestion {
	kind: QuestionKind;
	/** What Sense answers, one line: "Is the caller asking to scroll the page?". */
	instructions: string;
	/** noul: optional {true, false} descriptions; choice: option name to description; score: ordered level descriptions. */
	criteria?: NoulCriteria | ChoiceCriteria | ScoreCriteria;
	/** noul: P(true) must reach this to fire; score: the level index (a number) it must reach. Default 0.5 (noul), the top level (score). */
	atLeast?: number;
	/** choice only: the options that fire, each with the call's arguments (an option may bind params, "up" to `direction="up"`). The other options never fire. */
	fires?: Record<string, Record<string, ParamValue>>;
}

/** When a module's question is worth asking. The front door arms a module when any of these holds. */
export interface ModuleArm {
	/** Armed whatever is on screen, `app` and `url` or not: the instant commands. */
	always?: boolean;
	/** Armed for {@link AFTER_MS} after one of these modules or skills ran, or after any program for `"*"` ("again", "undo" follow what ran). */
	after?: string[];
}

/** How long a module armed by `after` stays armed once what it follows has run. */
export const AFTER_MS = 30_000;

/** What a module file holds. */
export interface ModuleDef {
	/** A python-style identifier: a program calls the module by it, `name(key=value)`. */
	name: string;
	/** One line: what it does. The arming question and omp read it. */
	description: string;
	params: ModuleParam[];
	/** Program statements, one per entry, with `{{param}}` where a param goes. No done(). */
	body: string[];
	/** The host (`mail.google.com`) or the native app's name it applies to; none means anywhere. */
	app?: string;
	/** A URL prefix that narrows `app` further. */
	url?: string;
	/** The question that fires it. Without one only a program calls it. */
	question?: ModuleQuestion;
	/** Without `arm`, it is armed whenever `app` and `url` match, and everywhere when it has none. */
	arm?: ModuleArm;
	origin: ModuleOrigin;
	createdMs: number;
	/** How long the planner took to write the program fresh, when it was recorded: what a call saves. */
	authoredMs?: number;
}

/** This machine's use of a module. */
export interface ModuleStats {
	successes: number;
	failures: number;
	lastUsedMs: number;
}

export type Module = ModuleDef & ModuleStats;

/** What the arming loop knows of the screen. What ran lately the library knows itself: it sees every program finish. */
export interface ArmContext {
	/** URL of the shared tab, when it is a page. */
	url?: string;
	/** A native app's name, when the screen is one. */
	app?: string;
}

/** What the front door asks of the module library. skills.ts's `SkillLibrary` is one. */
export interface ModuleRegistry {
	/** The modules with a question to ask now, best first, at most `max`. Cheap and synchronous: the arming loop calls it every wave, and it sees modules another process wrote. Only the armed ones' questions go to Sense. */
	armed(ctx: ArmContext, max?: number): Module[];
	/** A fired module finished its program (`ok`) or failed: counts for its reliability and for what runs "after" it. The executor's skill log does this itself when it is on. */
	ran(name: string, ok: boolean): void;
}

/** The wave answer a question's firing rule reads: `Result.value`, `Result.p` and `Result.top` of @urun-sh/sense. */
export interface Answer {
	value: boolean | string | number;
	p: number;
	top: string;
}

/** The key of a module's question in a Sense wave. */
export function questionKey(name: string): string {
	return `m_${name}`;
}

/** The call's arguments when `answer` fires the question, else undefined. A noul or score module fires with no arguments (its params' defaults). */
export function fires(question: ModuleQuestion, answer: Answer): Record<string, ParamValue> | undefined {
	if (question.kind === "choice") return Object.hasOwn(question.fires ?? {}, answer.top) ? question.fires?.[answer.top] : undefined;
	if (question.kind === "noul") return answer.p >= (question.atLeast ?? 0.5) ? {} : undefined;
	const top = Array.isArray(question.criteria) ? question.criteria.length - 1 : 0;
	return typeof answer.value === "number" && answer.value >= (question.atLeast ?? top) ? {} : undefined;
}

/** `text` as the inside of a program string literal quoted with `quote`. */
export function escapeLiteral(text: string, quote: string): string {
	return text.replace(/[\\\n\r\t\0]/g, char => ({ "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0" })[char] ?? char).replaceAll(quote, `\\${quote}`);
}

/** `name(key="v", n=3)` as program source. */
export function callStatement(name: string, args: Record<string, ParamValue>): string {
	const shown = Object.entries(args).map(([key, value]) => `${key}=${typeof value === "string" ? `"${escapeLiteral(value, '"')}"` : typeof value === "boolean" ? (value ? "True" : "False") : String(value)}`);
	return `${name}(${shown.join(", ")})`;
}

/** The program a fired module hands the executor (`executor.feed(...)`): the call, then done(). */
export function callSource(name: string, args: Record<string, ParamValue>): string {
	return `\`\`\`python\n${callStatement(name, args)}\ndone()\n\`\`\`\n`;
}
