/**
 * ⚡ Fast mode's act-first executor. While fast mode is on, the call's voice session is the planner:
 * it hears the caller and answers with one short task program, Python-shaped, in its reply text
 * ({@link PLANNER_INSTRUCTIONS}):
 *
 *   step("compose", until="Is a 'New Message' compose window open?", do=lambda: dom.click("button", "Compose"))
 *   step("to", until="Does the To field show alex@example.com?", do=lambda: dom.fill("textbox", "To", "alex@example.com"))
 *   done()
 *
 * Each statement runs the moment it is complete in the stream ({@link ProgramStream}), while the
 * planner is still writing the next one. A step acts at once (no check before it), then:
 *   - on the shared browser, the page itself confirms it (a filled field holds its text, a toggle
 *     reads aria-pressed, text that `until` quotes is shown) before the next step starts;
 *   - where the page cannot tell (the call desktop), Sense answers `until` on fresh stills in the
 *     background and the next step starts at once.
 * `done()` waits for those Sense answers and asks Sense the last `until` once more. A step that did
 * not work stops its program and tells the planner why; it answers with a program for the rest.
 */

/** The voice session's model while fast mode is on: the planner. */
export const PLANNER_MODEL = "s2s-fastmode";

/** The planner's whole instructions; the live surface takes them only at `session.start`. */
export const PLANNER_INSTRUCTIONS = [
	"OUTPUT CONTRACT. Your whole reply is ONE task program and nothing else: the first line of your reply is exactly ```python and the last line is exactly ```. Between the fences, every line is a top-level call to step(...) or done(), in task order, ending with done(). Never reply in prose, never ask a question, never call a tool, never repeat the user's words.",
	"",
	"The program is Python that a runtime executes block by block while you are still writing: each top-level call runs the moment it is complete.",
	"",
	"Injected globals (never import anything):",
	"- step(name, until, do=None, timeout_s=5.0): runs `do` (a zero-argument lambda) at once, then checks `until`. `until` is ONE yes/no question about what is visible on screen once the step has worked. If it stays no for timeout_s, the program stops and you are asked for a new tail.",
	"- dom.click(role, name): click the control with that accessible role and name.",
	"- dom.fill(role, name, text): replace the text of a field.",
	'- keys.press(key): press one key ("Enter", "ArrowLeft", "Control+a").',
	"- keys.type(text): type text into the focused element.",
	"- done(): the task is finished.",
	"",
	"Rules:",
	`- \`until\` asks about the screen only, never about what you did, and its last character is always "?". Text the user dictated goes inside single quotes with its own punctuation, then the "?": until="Does the message body say 'Meet at noon.'?".`,
	"- One step per user-visible change. A message starting [fast loop] reports a step that did not work: answer with a new program for the rest of the task.",
	"",
	'Example. Task: send an email to alex@example.com, subject Lunch, body "Meet at noon.". Screen: Gmail inbox; button "Compose"; links Inbox, Starred, Sent.',
	"```python",
	`step("compose", until="Is a 'New Message' compose window open?", do=lambda: dom.click("button", "Compose"))`,
	`step("to", until="Does the To field show alex@example.com?", do=lambda: dom.fill("textbox", "To", "alex@example.com"))`,
	`step("subject", until="Does the Subject field show Lunch?", do=lambda: dom.fill("textbox", "Subject", "Lunch"))`,
	`step("body", until="Does the message body say 'Meet at noon.'?", do=lambda: dom.fill("textbox", "Message Body", "Meet at noon."))`,
	`step("send", until="Is a 'Message sent' toast shown?", do=lambda: dom.click("button", "Send"))`,
	"done()",
	"```",
].join("\n");

/** What one step does on the screen. */
export type StepAction =
	| { kind: "dom.click"; role: string; name: string }
	| { kind: "dom.fill"; role: string; name: string; text: string }
	| { kind: "keys.press"; key: string }
	| { kind: "keys.type"; text: string };

export interface Step {
	name: string;
	/** One yes/no question about the screen once the step has worked. */
	until: string;
	/** None: the step only waits for `until`. */
	action?: StepAction;
	timeoutMs: number;
}

export type Statement = { kind: "step"; step: Step } | { kind: "done" };

/** A step's `until` waits at least this long for Sense when the page cannot confirm it. */
export const SENSE_CONFIRM_MIN_MS = 8_000;
/** Sense polls start at most this often, so a failing Sense cannot spin. */
const SENSE_POLL_MS = 100;
const DEFAULT_TIMEOUT_S = 5;

type Value = string | number | null | Call;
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
		const number = /^-?\d+(\.\d+)?/.exec(this.src.slice(this.#i));
		if (number) {
			this.#i += number[0].length;
			return Number(number[0]);
		}
		const name = this.#ident();
		if (name === "None") return null;
		if (name === "lambda") {
			this.#eat(":");
			return this.#call(this.#ident());
		}
		return this.#call(name);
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

function stepAction(call: Call): StepAction {
	const [a, b, c] = call.args;
	switch (call.fn) {
		case "dom.click":
			return { kind: "dom.click", role: text(a, "dom.click role"), name: text(b, "dom.click name") };
		case "dom.fill":
			return { kind: "dom.fill", role: text(a, "dom.fill role"), name: text(b, "dom.fill name"), text: text(c, "dom.fill text") };
		case "keys.press":
			return { kind: "keys.press", key: text(a, "keys.press key") };
		case "keys.type":
			return { kind: "keys.type", text: text(a, "keys.type text") };
		default:
			throw new Error(`unknown action ${call.fn}`);
	}
}

/** One complete statement of the program, or the reason it is not one. */
export function parseStatement(src: string): Statement | string {
	try {
		const call = new Reader(src).statement();
		if (call.fn === "done") return { kind: "done" };
		if (call.fn !== "step") return `unknown statement ${call.fn}`;
		const [name, until, run, timeout] = call.args;
		const { name: nameKw = name, until: untilKw = until, do: doKw = run, timeout_s: timeoutKw = timeout } = call.kwargs;
		if (doKw !== undefined && doKw !== null && typeof doKw !== "object") throw new Error("do must be a lambda");
		const timeoutS = timeoutKw ?? DEFAULT_TIMEOUT_S;
		if (typeof timeoutS !== "number" || timeoutS <= 0) throw new Error("timeout_s must be a positive number");
		const step: Step = { name: text(nameKw, "step name"), until: text(untilKw, "until"), timeoutMs: timeoutS * 1000 };
		if (doKw) step.action = stepAction(doKw);
		return { kind: "step", step };
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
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

/** The shown screen, as the executor drives it. */
export interface Surface {
	/** Runs one step's action. */
	run(action: StepAction): Promise<void>;
	/** The page's own answer to whether the step worked, or undefined when it cannot tell (Sense answers instead). */
	check(action: StepAction, until: string, timeoutMs: number): Promise<boolean | undefined>;
}

export interface ExecutorOptions {
	/** The screen the call shows now; undefined when none is shared. */
	surface(): Surface | undefined;
	/** Sense's yes or no to `until` on a fresh still of the shown screen. */
	sense(until: string): Promise<boolean>;
	/** Tells the planner why its program stopped; it answers with a program for the rest. */
	wake(text: string): void;
	onDone(): void;
	log?(line: string): void;
}

/** One program's run: its Sense answers still out, and whether it stopped. */
interface Run {
	confirms: Promise<boolean>[];
	steps: string[];
	lastUntil: string | undefined;
	stopped: boolean;
}

/** Runs the planner's programs as they stream: statements in order, each acting the moment it parses. */
export class Executor {
	#o: ExecutorOptions;
	#stream = new ProgramStream();
	#run: Run | undefined;
	/** Statements run one at a time, in program order. */
	#queue: Promise<void> = Promise.resolve();

	constructor(o: ExecutorOptions) {
		this.#o = o;
	}

	/** The planner's reply text as it arrives. */
	feed(delta: string): void {
		for (const event of this.#stream.feed(delta)) {
			if (event.kind === "start") {
				// A new program replaces the one running: the caller asked for something new.
				if (this.#run) this.#run.stopped = true;
				const run: Run = { confirms: [], steps: [], lastUntil: undefined, stopped: false };
				this.#run = run;
			} else if (event.kind === "statement") {
				const run = this.#run;
				if (!run) continue;
				const statement = parseStatement(event.src);
				// A statement that throws must not skip every statement after it.
				this.#queue = this.#queue.then(() => this.#do(run, statement)).catch((error: unknown) => this.#o.log?.(`[fast loop] ${error instanceof Error ? error.message : String(error)}`));
			}
		}
	}

	/** Stops the running program: fast mode went off or the call ended. */
	stop(): void {
		if (this.#run) this.#run.stopped = true;
		this.#run = undefined;
	}

	async #do(run: Run, statement: Statement | string): Promise<void> {
		if (run.stopped) return;
		if (typeof statement === "string") return this.#fail(run, "program", `the line did not parse: ${statement}`);
		if (statement.kind === "done") return this.#done(run);
		const { step } = statement;
		run.lastUntil = step.until;
		if (!step.action) {
			if (!(await this.#confirm(step))) return this.#fail(run, step.name, `the screen never showed: ${step.until}`);
			run.steps.push(step.name);
			return;
		}
		const surface = this.#o.surface();
		if (!surface) return this.#fail(run, step.name, "no screen is shared");
		try {
			await surface.run(step.action);
		} catch (error) {
			return this.#fail(run, step.name, error instanceof Error ? error.message : String(error));
		}
		const checked = await surface.check(step.action, step.until, step.timeoutMs).catch(() => false);
		if (checked === false) return this.#fail(run, step.name, `the page does not show it: ${step.until}`);
		if (checked === undefined) {
			const confirm = this.#confirm(step);
			run.confirms.push(confirm);
			void confirm.then(ok => {
				if (!ok) this.#fail(run, step.name, `the screen never showed: ${step.until}`);
			});
		}
		run.steps.push(step.name);
	}

	/** Sense on `until` until it says yes or the step's time (at least {@link SENSE_CONFIRM_MIN_MS}) runs out. */
	async #confirm(step: Step): Promise<boolean> {
		const deadline = Date.now() + Math.max(step.timeoutMs, SENSE_CONFIRM_MIN_MS);
		while (Date.now() < deadline) {
			const started = Date.now();
			if (await this.#o.sense(step.until).catch(() => false)) return true;
			await Bun.sleep(Math.max(0, SENSE_POLL_MS - (Date.now() - started)));
		}
		return false;
	}

	async #done(run: Run): Promise<void> {
		const confirmed = await Promise.all(run.confirms);
		if (run.stopped || confirmed.includes(false)) return;
		if (run.lastUntil !== undefined && !(await this.#o.sense(run.lastUntil).catch(() => false))) return this.#fail(run, "done", `the screen does not show: ${run.lastUntil}`);
		if (run.stopped) return;
		run.stopped = true;
		this.#o.onDone();
	}

	#fail(run: Run, step: string, why: string): void {
		if (run.stopped) return;
		run.stopped = true;
		this.#o.log?.(`[fast loop] step ${step}: ${why}`);
		this.#o.wake(`[fast loop] step "${step}" did not work: ${why}. Steps that worked: ${run.steps.join(", ") || "none"}. Answer with a new program for the rest of the task.`);
	}
}
