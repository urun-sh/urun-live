/**
 * ⚡ Fast mode's act-first executor. While fast mode is on, the call's voice session is the planner:
 * it hears the caller and answers with one short task program, Python-shaped, in its reply text
 * (PLANNER_INSTRUCTIONS in program.ts):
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

import { ProgramStream, parseStatement, type Statement, type Step, type StepAction } from "./program";

/** The voice session's model while fast mode is on: the planner. */
export const PLANNER_MODEL = "s2s-fastmode";

/** A step's `until` waits at least this long for Sense when the page cannot confirm it. */
export const SENSE_CONFIRM_MIN_MS = 8_000;
/** Sense polls start at most this often, so a failing Sense cannot spin. */
const SENSE_POLL_MS = 100;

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
