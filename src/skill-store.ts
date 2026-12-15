/**
 * ⚡ Fast mode's skill folders, in the agent's home (`<home>/skills`, see {@link homeSkillsDir}). A skill is
 * a saved task program with parameters (skills.ts runs and ranks them), one folder per skill so that omp
 * lists it as a skill too:
 *
 *   <name with - for _>/SKILL.md      frontmatter `name` and `description`, then what it is for
 *   <name with - for _>/program.py    the program's statements, `{{param}}` where a value goes
 *   <name with - for _>/params.json   the skill's name, typed params, app/url, origin, times
 *
 * A directory of them can be copied to another machine or committed. This machine's success and failure
 * counts and last-used times are not part of a skill: they live beside the folders in `.stats.json`.
 * Any process may add a skill folder (the local omp agent does, when the planner escalates): the store
 * re-reads folders whose files changed, so a new skill shows on the next call. Folders that do not parse
 * are skipped and reported once, never thrown.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { homeDir } from "./home/home";
import type { Module, ModuleArm, ModuleDef, ModuleOrigin, ModuleParam, ModuleQuestion, ModuleStats, ParamType, ParamValue } from "./module";
import { ProgramStream } from "./program";

/** Names no skill may take: the grammar's own. */
export const RESERVED_NAMES: Record<string, true> = { learn: true, step: true, repeat: true, when: true, cancel: true, done: true, answer: true, dexter: true, dom: true, keys: true, pointer: true, browser: true, overlay: true, lambda: true, None: true, True: true, False: true };

export const NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;

const ORIGINS: ModuleOrigin[] = ["recorded", "omp", "hand", "builtin"];
const KINDS: Record<string, true> = { noul: true, choice: true, score: true };
const TYPES: ParamType[] = ["string", "number", "boolean"];

/** A question as a {@link ModuleQuestion}, or the reason it can't fire the module: a fired call has no caller to fill in a param, so each param needs a default or an option that binds it. */
function parseQuestion(value: unknown, params: ModuleParam[]): ModuleQuestion | string {
	const raw = value as { kind?: unknown; instructions?: unknown; criteria?: unknown; atLeast?: unknown; fires?: unknown } | null;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "question must be an object";
	if (typeof raw.kind !== "string" || !Object.hasOwn(KINDS, raw.kind)) return "question.kind must be noul, choice or score";
	if (typeof raw.instructions !== "string" || !raw.instructions.trim() || raw.instructions.includes("\n")) return "question.instructions must be one non-empty line";
	const kind = raw.kind as ModuleQuestion["kind"];
	const question: ModuleQuestion = { kind, instructions: raw.instructions.trim() };
	if (raw.atLeast !== undefined) {
		if (typeof raw.atLeast !== "number" || !Number.isFinite(raw.atLeast) || kind === "choice") return "question.atLeast is a number for a noul or score question";
		question.atLeast = raw.atLeast;
	}
	const unbound = (bound: Record<string, ParamValue>) => params.find(param => param.default === undefined && !Object.hasOwn(bound, param.name));
	if (kind === "choice") {
		const options = raw.criteria as Record<string, unknown> | null;
		if (typeof options !== "object" || options === null || Array.isArray(options) || Object.keys(options).length < 2 || !Object.values(options).every(text => typeof text === "string" && text)) return "a choice question needs criteria: at least two options, each with a description";
		question.criteria = options as Record<string, string>;
		const fires = raw.fires as Record<string, Record<string, unknown>> | null;
		if (typeof fires !== "object" || fires === null || Array.isArray(fires) || Object.keys(fires).length === 0) return "a choice question needs fires: the options that fire it";
		question.fires = {};
		for (const [option, args] of Object.entries(fires)) {
			if (!Object.hasOwn(options, option)) return `fires names ${option}, which is not an option`;
			if (typeof args !== "object" || args === null || Array.isArray(args)) return `fires ${option} must be an object of arguments`;
			for (const [key, arg] of Object.entries(args)) {
				const param = params.find(item => item.name === key);
				if (!param) return `fires ${option}: ${key} is not a param`;
				if (typeof arg !== param.type) return `fires ${option}: ${key} must be a ${param.type}`;
			}
			const missing = unbound(args as Record<string, ParamValue>);
			if (missing) return `fires ${option} leaves ${missing.name} unset, and it has no default`;
			question.fires[option] = args as Record<string, ParamValue>;
		}
		return question;
	}
	if (raw.fires !== undefined) return "only a choice question has fires";
	const missing = unbound({});
	if (missing) return `a ${kind} question fires with no arguments, so ${missing.name} needs a default`;
	if (raw.criteria !== undefined) {
		const criteria = raw.criteria as unknown;
		if (kind === "score") {
			if (!Array.isArray(criteria) || criteria.length < 2 || criteria.length > 10 || !criteria.every(text => typeof text === "string" && text)) return "a score question's criteria is 2 to 10 level descriptions";
		} else {
			const pair = criteria as { true?: unknown; false?: unknown } | null;
			if (typeof pair !== "object" || pair === null || typeof pair.true !== "string" || typeof pair.false !== "string") return "a noul question's criteria is {true, false} descriptions";
		}
		question.criteria = criteria as ModuleQuestion["criteria"];
	}
	return question;
}

/** A skill file's JSON as a {@link ModuleDef}, or the reason it is not one. */
export function parseModuleDef(value: unknown): ModuleDef | string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "not an object";
	const { name, description, params, body, app, url, question, arm, origin, createdMs, authoredMs } = value as Record<string, unknown>;
	if (typeof name !== "string" || !NAME_RE.test(name)) return "name must be lower-case letters, digits and _, starting with a letter";
	if (Object.hasOwn(RESERVED_NAMES, name)) return `${name} is a word of the program grammar`;
	if (typeof description !== "string" || !description.trim() || description.includes("\n")) return "description must be one non-empty line";
	if (!Array.isArray(params)) return "params must be a list";
	const seen = new Set<string>();
	const parsed: ModuleParam[] = [];
	for (const item of params) {
		const raw = item as { name?: unknown; type?: unknown; default?: unknown } | null;
		if (typeof raw !== "object" || raw === null || typeof raw.name !== "string" || !NAME_RE.test(raw.name)) return "a param needs a name like a python identifier";
		if (seen.has(raw.name)) return `param ${raw.name} is listed twice`;
		seen.add(raw.name);
		if (!TYPES.includes(raw.type as ParamType)) return `param ${raw.name}: type must be string, number or boolean`;
		const param: ModuleParam = { name: raw.name, type: raw.type as ParamType };
		if (raw.default !== undefined) {
			if (typeof raw.default !== param.type) return `param ${raw.name}: default is not a ${param.type}`;
			param.default = raw.default as ParamValue;
		}
		parsed.push(param);
	}
	if (!Array.isArray(body) || body.length === 0 || !body.every(line => typeof line === "string" && line.trim())) return "body must be a non-empty list of statements";
	if (app !== undefined && (typeof app !== "string" || !app)) return "app must be a non-empty string";
	if (url !== undefined && (typeof url !== "string" || !url)) return "url must be a non-empty string";
	if (!ORIGINS.includes(origin as ModuleOrigin)) return "origin must be recorded, omp, hand or builtin";
	let asked: ModuleQuestion | undefined;
	if (question !== undefined) {
		const problem = parseQuestion(question, parsed);
		if (typeof problem === "string") return problem;
		asked = problem;
	}
	let armed: ModuleArm | undefined;
	if (arm !== undefined) {
		const raw = arm as { always?: unknown; after?: unknown } | null;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "arm must be an object";
		if (raw.always !== undefined && typeof raw.always !== "boolean") return "arm.always must be true or false";
		if (raw.after !== undefined && !(Array.isArray(raw.after) && raw.after.every(item => typeof item === "string" && (item === "*" || NAME_RE.test(item))))) return "arm.after must be a list of module names, or \"*\"";
		armed = { ...(raw.always !== undefined ? { always: raw.always } : {}), ...(raw.after !== undefined ? { after: raw.after as string[] } : {}) };
		if (asked === undefined) return "arm needs a question: a module with none is only called by a program";
	}
	if (typeof createdMs !== "number" || !Number.isFinite(createdMs)) return "createdMs must be a number";
	if (authoredMs !== undefined && (typeof authoredMs !== "number" || !(authoredMs >= 0))) return "authoredMs must be a number";
	return {
		name,
		description: description.trim(),
		params: parsed,
		body: body as string[],
		...(app !== undefined ? { app: app as string } : {}),
		...(url !== undefined ? { url: url as string } : {}),
		...(asked ? { question: asked } : {}),
		...(armed ? { arm: armed } : {}),
		origin: origin as ModuleOrigin,
		createdMs,
		...(authoredMs !== undefined ? { authoredMs: authoredMs as number } : {}),
	};
}

/** The agent home's skills folder: `$URUN_LIVE_HOME/skills`, else `<agent dir>/urun-live/home/skills`. */
export function homeSkillsDir(hostAgentDir?: string): string {
	return path.join(homeDir(hostAgentDir), "skills");
}

/** The folder a skill lives in: the Agent Skills name rule allows no underscore. */
export function skillFolder(name: string): string {
	return name.replaceAll("_", "-");
}

const PY_TYPE: Record<ParamType, string> = { string: "str", number: "float", boolean: "bool" };

/** `send_email(to: str, subject: str = "Hi")`: how the planner is shown a skill. */
export function signature(skill: Pick<ModuleDef, "name" | "params">): string {
	const required = skill.params.filter(param => param.default === undefined);
	const optional = skill.params.filter(param => param.default !== undefined);
	const show = (param: ModuleParam) => {
		if (param.default === undefined) return `${param.name}: ${PY_TYPE[param.type]}`;
		const text = typeof param.default === "string" ? JSON.stringify(param.default.length > 24 ? `${param.default.slice(0, 23)}…` : param.default) : typeof param.default === "boolean" ? (param.default ? "True" : "False") : String(param.default);
		return `${param.name}: ${PY_TYPE[param.type]} = ${text}`;
	};
	return `${skill.name}(${[...required, ...optional].map(show).join(", ")})`;
}

const STATS_FILE = ".stats.json";
const METRICS_FILE = ".metrics.jsonl";
const NO_STATS: ModuleStats = { successes: 0, failures: 0, lastUsedMs: 0 };
const FILES = ["SKILL.md", "program.py", "params.json"];

function writeAtomic(file: string, text: string): void {
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}

/** `description:` of a SKILL.md's frontmatter (plain, or a JSON string), else undefined. */
function frontmatterDescription(md: string): string | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
	const line = match?.[1].split(/\r?\n/).find(item => item.startsWith("description:"));
	if (line === undefined) return undefined;
	const value = line.slice("description:".length).trim();
	if (value.startsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(value);
			return typeof parsed === "string" ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return value || undefined;
}

/** The statements in a program.py: one per top-level call, however many lines it spans; comments are dropped. */
export function programStatements(text: string): string[] {
	const out: string[] = [];
	for (const event of new ProgramStream().feed(`\`\`\`python\n${text}\n\`\`\`\n`)) if (event.kind === "statement") out.push(event.src.trim());
	return out;
}

function skillMarkdown(def: ModuleDef): string {
	return [
		"---",
		`name: ${skillFolder(def.name)}`,
		`description: ${JSON.stringify(def.description)}`,
		"---",
		`# ${def.name}`,
		"",
		def.description,
		"",
		`A ⚡ fast mode skill: the voice agent's planner calls it in a task program as \`${signature(def)}\`.${def.app ? ` It applies on ${def.app}.` : ""}`,
		"The steps are in program.py and its parameters in params.json; `{{param}}` in a step stands for the call's value.",
		"",
	].join("\n");
}

export class SkillStore {
	#defs = new Map<string, { stamp: string; def: ModuleDef }>();
	#stats: { mtimeMs: number; byName: Record<string, ModuleStats> } | undefined;
	#warned = new Set<string>();

	constructor(
		/** The skills folder. */
		readonly dir: string,
		/** Told once about each skill folder that could not be read; the store skips it. */
		private readonly warn: (line: string) => void = () => {},
	) {}

	/** Every skill, with this machine's stats, by name. Re-reads what changed on disk. */
	list(): Module[] {
		let folders: string[];
		try {
			folders = fs.readdirSync(this.dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const alive = new Set<string>();
		for (const folder of folders) {
			alive.add(folder);
			let stamp: string;
			try {
				stamp = FILES.map(file => fs.statSync(path.join(this.dir, folder, file)).mtimeMs).join(",");
			} catch {
				// Not (yet) a skill: omp may still be writing it, or it is another kind of folder.
				this.#defs.delete(folder);
				continue;
			}
			if (this.#defs.get(folder)?.stamp === stamp) continue;
			const def = this.#read(folder, stamp);
			if (def) this.#defs.set(folder, { stamp, def });
			else this.#defs.delete(folder);
		}
		for (const folder of this.#defs.keys()) if (!alive.has(folder)) this.#defs.delete(folder);
		const stats = this.#readStats();
		return [...this.#defs.values()].map(({ def }) => ({ ...def, ...(stats[def.name] ?? NO_STATS) })).sort((a, b) => a.name.localeCompare(b.name));
	}

	/** This machine's counts for a module that is not in the folder (a built-in). */
	statsOf(name: string): ModuleStats {
		return this.#readStats()[name] ?? NO_STATS;
	}

	get(name: string): Module | undefined {
		return this.list().find(skill => skill.name === name);
	}

	/** Writes a skill's folder. Refuses to replace one unless `replace`. The reason it was refused, else undefined. */
	save(def: ModuleDef, replace = false): string | undefined {
		const checked = parseModuleDef(def);
		if (typeof checked === "string") return checked;
		const folder = path.join(this.dir, skillFolder(def.name));
		if (!replace && fs.existsSync(folder)) return `skill ${def.name} exists`;
		fs.mkdirSync(folder, { recursive: true });
		const { description, body, ...meta } = checked;
		writeAtomic(path.join(folder, "params.json"), `${JSON.stringify(meta, null, "\t")}\n`);
		writeAtomic(path.join(folder, "program.py"), `${body.join("\n")}\n`);
		writeAtomic(path.join(folder, "SKILL.md"), skillMarkdown(checked));
		return undefined;
	}

	remove(name: string): void {
		fs.rmSync(path.join(this.dir, skillFolder(name)), { recursive: true, force: true });
		const stats = this.#readStats();
		if (name in stats) {
			delete stats[name];
			this.#writeStats(stats);
		}
	}

	/** One use of a skill finished: counts it and stamps the last-used time. */
	record(name: string, ok: boolean, atMs: number): void {
		const stats = this.#readStats();
		const was = stats[name] ?? NO_STATS;
		stats[name] = { successes: was.successes + (ok ? 1 : 0), failures: was.failures + (ok ? 0 : 1), lastUsedMs: atMs };
		this.#writeStats(stats);
	}

	/** One line of the metrics log, `<dir>/.metrics.jsonl`, for the bench. */
	appendMetric(entry: Record<string, unknown>): void {
		fs.mkdirSync(this.dir, { recursive: true });
		fs.appendFileSync(path.join(this.dir, METRICS_FILE), `${JSON.stringify(entry)}\n`);
	}

	/** The skill in a folder, or why it is not one. */
	#parse(folder: string): ModuleDef | string {
		try {
			const read = (file: string) => fs.readFileSync(path.join(this.dir, folder, file), "utf8");
			const meta = JSON.parse(read("params.json")) as Record<string, unknown> | null;
			const description = frontmatterDescription(read("SKILL.md"));
			if (description === undefined) return "SKILL.md has no description";
			const def = parseModuleDef({ ...meta, description, body: programStatements(read("program.py")) });
			if (typeof def === "string") return def;
			return skillFolder(def.name) === folder ? def : `it names itself ${def.name}`;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	#read(folder: string, stamp: string): ModuleDef | undefined {
		const def = this.#parse(folder);
		if (typeof def !== "string") return def;
		if (!this.#warned.has(`${folder}:${stamp}`)) {
			this.#warned.add(`${folder}:${stamp}`);
			this.warn(`skill folder ${folder} skipped: ${def}`);
		}
		return undefined;
	}

	/** Why each folder that holds files of a skill is not one, read fresh: for a writer checking what it wrote. */
	problems(): Record<string, string> {
		const out: Record<string, string> = {};
		let folders: fs.Dirent[] = [];
		try {
			folders = fs.readdirSync(this.dir, { withFileTypes: true });
		} catch {}
		for (const entry of folders) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const missing = FILES.filter(file => !fs.existsSync(path.join(this.dir, entry.name, file)));
			if (missing.length === FILES.length) continue;
			const why = missing.length ? `missing ${missing.join(", ")}` : this.#parse(entry.name);
			if (typeof why === "string") out[entry.name] = why;
		}
		return out;
	}

	#readStats(): Record<string, ModuleStats> {
		const file = path.join(this.dir, STATS_FILE);
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(file).mtimeMs;
		} catch {
			this.#stats = undefined;
			return {};
		}
		if (this.#stats?.mtimeMs === mtimeMs) return structuredClone(this.#stats.byName);
		const byName: Record<string, ModuleStats> = {};
		try {
			const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Partial<ModuleStats> | null> | null;
			for (const [name, value] of Object.entries(raw ?? {})) {
				if (typeof value?.successes === "number" && typeof value.failures === "number" && typeof value.lastUsedMs === "number") {
					byName[name] = { successes: value.successes, failures: value.failures, lastUsedMs: value.lastUsedMs };
				}
			}
		} catch (error) {
			this.warn(`${STATS_FILE} skipped: ${error instanceof Error ? error.message : String(error)}`);
		}
		this.#stats = { mtimeMs, byName };
		return structuredClone(byName);
	}

	#writeStats(stats: Record<string, ModuleStats>): void {
		fs.mkdirSync(this.dir, { recursive: true });
		writeAtomic(path.join(this.dir, STATS_FILE), `${JSON.stringify(stats, null, "\t")}\n`);
		this.#stats = undefined;
	}
}
