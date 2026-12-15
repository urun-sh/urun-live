/**
 * ⚡ Fast mode's act-first executor. While fast mode is on, the call's voice session is the planner:
 * it hears the caller and answers with one short task program, Python-shaped, in its reply text
 * (PLANNER_INSTRUCTIONS in program.ts):
 *
 *   step("compose", do=lambda: dom.click("button", "Compose"), until="Is a 'New Message' compose window open?")
 *   step("to", do=lambda: dom.fill("textbox", "To", "alex@example.com"), until="Does the To field show alex@example.com?")
 *   done()
 *
 * Each statement runs the moment it is complete in the stream ({@link ProgramStream}), while the
 * planner is still writing the next one. A step written `do` first starts its actions the moment
 * its `do=...` argument is complete, in program order, while its `until` still streams. A step acts
 * at once (no check before it), running its actions in order, then:
 *   - on the shared browser, the page itself confirms it (a filled field holds its text, a toggle
 *     reads aria-pressed, text that `until` quotes is shown) before the next step starts;
 *   - where the page cannot tell (the call desktop, a `dexter` gesture), Sense answers `until` on
 *     fresh stills in the background and the next step starts at once.
 * Overlay and answer actions draw on the caller's page and need no check. `repeat` runs its actions
 * every `every_s` until Sense says yes to `until`; `when` watches its event with Sense in the
 * background and runs its actions once. `done()` waits for the Sense answers and asks Sense the last
 * `until` once more. A step that did not work stops its program and tells the planner why; it
 * answers with a program for the rest.
 *
 * Programs are continuous: the planner writes one per clause while the caller is still talking, and
 * each new program runs after the ones before it. A program that opens with `cancel()` stops every
 * earlier program and watcher the moment it parses.
 */

import { ProgramStream, parseDo, parseStatement, type Statement, type Step, type StepAction } from "./program";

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
	/** The next step's actions, started from its `do=...` before the step was complete: their error, else undefined. */
	early: Promise<string | undefined> | undefined;
	/** Cancelled, failed, or fast mode went off: its statements and watchers stop. */
	stopped: boolean;
	/** Reached done(); its `when` watchers keep watching. */
	finished: boolean;
}

/** Runs the planner's programs as they stream: statements in order, each acting the moment it parses. */
export class Executor {
	#o: ExecutorOptions;
	#stream = new ProgramStream();
	/** Programs not stopped, oldest first; the last takes new statements. */
	#runs: Run[] = [];
	/** Statements run one at a time, in program order, across programs. */
	#queue: Promise<void> = Promise.resolve();

	constructor(o: ExecutorOptions) {
		this.#o = o;
	}

	/** The planner's reply text as it arrives. */
	feed(delta: string): void {
		for (const event of this.#stream.feed(delta)) {
			if (event.kind === "start") {
				// A new program runs after the ones before it: the caller's next clause.
				this.#runs = this.#runs.filter(run => !run.stopped);
				this.#runs.push({ confirms: [], steps: [], lastUntil: undefined, early: undefined, stopped: false, finished: false });
			} else if (event.kind === "do") {
				const run = this.#runs.at(-1);
				const actions = run ? parseDo(event.src) : [];
				// A do that does not parse yet fails with its whole statement.
				if (!run || typeof actions === "string" || actions.length === 0) continue;
				const early = this.#queue.then(() => (run.stopped ? "stopped" : this.#act(actions)));
				run.early = early;
				this.#queue = early.then(() => undefined);
			} else if (event.kind === "statement") {
				const run = this.#runs.at(-1);
				if (!run) continue;
				const early = run.early;
				run.early = undefined;
				const statement = parseStatement(event.src);
				// cancel() takes effect as it parses, not behind the statements it stops.
				if (typeof statement !== "string" && statement.kind === "cancel") {
					for (const earlier of this.#runs) if (earlier !== run) earlier.stopped = true;
					this.#runs = [run];
					continue;
				}
				// A statement that throws must not skip every statement after it.
				this.#queue = this.#queue.then(() => this.#do(run, statement, early)).catch((error: unknown) => this.#o.log?.(`[fast loop] ${error instanceof Error ? error.message : String(error)}`));
			}
		}
	}

	/** Stops every program and watcher: fast mode went off or the call ended. */
	stop(): void {
		for (const run of this.#runs) run.stopped = true;
		this.#runs = [];
	}

	async #do(run: Run, statement: Statement | string, early?: Promise<string | undefined>): Promise<void> {
		if (run.stopped) return;
		if (typeof statement === "string") return this.#fail(run, "program", `the line did not parse: ${statement}`);
		switch (statement.kind) {
			case "done":
				return this.#done(run);
			case "act": {
				const error = await this.#act(statement.actions);
				if (error) this.#fail(run, statement.actions[0].kind, error);
				return;
			}
			case "when":
				void this.#when(run, statement.step);
				return;
			case "repeat":
				return this.#repeat(run, statement.step, statement.everyMs);
			case "step":
				return this.#step(run, statement.step, early);
		}
	}

	/** `early`: the step's actions, already started from its `do=...`. */
	async #step(run: Run, step: Step, early?: Promise<string | undefined>): Promise<void> {
		run.lastUntil = step.until;
		if (step.actions.length === 0) {
			if (!(await this.#confirm(step))) return this.#fail(run, step.name, `the screen never showed: ${step.until}`);
			run.steps.push(step.name);
			return;
		}
		const surface = this.#o.surface();
		if (!surface) return this.#fail(run, step.name, "no screen is shared");
		const error = await (early ?? this.#act(step.actions, surface));
		if (error) return this.#fail(run, step.name, error);
		// Overlays draw on the caller's page, not the screen: nothing there to check.
		const last = step.actions.findLast(action => action.kind !== "overlay");
		if (!last) {
			run.steps.push(step.name);
			return;
		}
		const checked = await surface.check(last, step.until, step.timeoutMs).catch(() => false);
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

	/** Runs actions in order on the shown screen; the first one's failure, else undefined. */
	async #act(actions: StepAction[], surface = this.#o.surface()): Promise<string | undefined> {
		if (!surface) return "no screen is shared";
		try {
			for (const action of actions) await surface.run(action);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		return undefined;
	}

	/** Runs the actions every `everyMs` while Sense watches `until`; stops at yes, fails at the timeout. */
	async #repeat(run: Run, step: Step, everyMs: number): Promise<void> {
		run.lastUntil = step.until;
		const deadline = Date.now() + step.timeoutMs;
		let seen = false;
		let over = false;
		const watch = (async () => {
			while (!over && !run.stopped && Date.now() < deadline) {
				const started = Date.now();
				if (await this.#o.sense(step.until).catch(() => false)) {
					seen = true;
					return;
				}
				await Bun.sleep(Math.max(0, SENSE_POLL_MS - (Date.now() - started)));
			}
		})();
		let error: string | undefined;
		while (!seen && !run.stopped && Date.now() < deadline) {
			const started = Date.now();
			error = await this.#act(step.actions);
			if (error) break;
			await Bun.sleep(Math.max(0, everyMs - (Date.now() - started)));
		}
		over = true;
		await watch;
		if (run.stopped) return;
		if (error) return this.#fail(run, step.name, error);
		if (!seen) return this.#fail(run, step.name, `the screen never showed: ${step.until}`);
		run.steps.push(step.name);
	}

	/** Watches the event with Sense in the background; runs the actions once when it is yes. */
	async #when(run: Run, step: Step): Promise<void> {
		const deadline = Date.now() + step.timeoutMs;
		while (!run.stopped && Date.now() < deadline) {
			const started = Date.now();
			if (await this.#o.sense(step.until).catch(() => false)) {
				if (run.stopped) return;
				const error = await this.#act(step.actions);
				if (error) return this.#fail(run, step.name, error);
				run.steps.push(step.name);
				this.#o.log?.(`[fast loop] ${step.name}: ${step.until} yes; acted`);
				return;
			}
			await Bun.sleep(Math.max(0, SENSE_POLL_MS - (Date.now() - started)));
		}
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
		if (run.stopped || run.finished || confirmed.includes(false)) return;
		if (run.lastUntil !== undefined && !(await this.#o.sense(run.lastUntil).catch(() => false))) return this.#fail(run, "done", `the screen does not show: ${run.lastUntil}`);
		if (run.stopped) return;
		run.finished = true;
		this.#o.onDone();
	}

	#fail(run: Run, step: string, why: string): void {
		if (run.stopped) return;
		run.stopped = true;
		this.#o.log?.(`[fast loop] step ${step}: ${why}`);
		this.#o.wake(`[fast loop] step "${step}" did not work: ${why}. Steps that worked: ${run.steps.join(", ") || "none"}. Answer with a new program for the rest of the task.`);
	}
}
