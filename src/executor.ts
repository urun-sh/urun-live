/**
 * ⚡ Fast mode's act-first executor. It runs the programs of the modules Sense fires (front-door.ts):
 * one short task program, Python-shaped (program.ts):
 *
 *   step("compose", until="Is a 'New Message' compose window open?", do=lambda: dom.click("button", "Compose"))
 *   step("to", until="Does the To field show alex@example.com?", do=lambda: dom.fill("textbox", "To", "alex@example.com"))
 *   done()
 *
 * Statements run in order, one at a time ({@link ProgramStream} cuts them). A step acts at once (no
 * check before it), running its actions in order, then:
 *   - on the shared browser, the page itself confirms it (a filled field holds its text, a toggle
 *     reads aria-pressed, text that `until` quotes is shown) before the next step starts;
 *   - where the page cannot tell (the call desktop, a `dexter` gesture), Sense answers `until` on
 *     fresh stills in the background and the next step starts at once.
 * Overlay and answer actions draw on the caller's page and need no check. `repeat` runs its actions
 * every `every_s` until Sense says yes to `until`; `when` watches its event with Sense in the
 * background and runs its actions once. `done()` waits for the Sense answers and asks Sense the last
 * `until` once more. A step that did not work stops its program and reports why
 * ({@link ExecutorOptions.failed}). A new program replaces the one running.
 */

import { ProgramStream, parseStatement, type Statement, type Step, type StepAction } from "./program";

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
	/** Why the running program stopped. */
	failed(text: string): void;
	onDone(): void;
	log?(line: string): void;
}

/** One program's run: its Sense answers still out, and whether it stopped. */
interface Run {
	confirms: Promise<boolean>[];
	steps: string[];
	lastUntil: string | undefined;
	/** Replaced, failed, or fast mode went off: its statements and watchers stop. */
	stopped: boolean;
	/** Reached done(); its `when` watchers keep watching. */
	finished: boolean;
}

/** Runs module programs: statements in order, each acting the moment it parses. */
export class Executor {
	#o: ExecutorOptions;
	#stream = new ProgramStream();
	/** The program running, and its `when` watchers. */
	#run: Run | undefined;
	/** Statements run one at a time, in program order. */
	#queue: Promise<void> = Promise.resolve();

	constructor(o: ExecutorOptions) {
		this.#o = o;
	}

	/** Runs one module's program; it replaces the program running and its watchers. */
	run(program: string): void {
		for (const event of this.#stream.feed(`\`\`\`python\n${program}\n\`\`\`\n`)) {
			if (event.kind === "start") {
				this.stop();
				this.#run = { confirms: [], steps: [], lastUntil: undefined, stopped: false, finished: false };
			} else if (event.kind === "statement") {
				const run = this.#run;
				if (!run) continue;
				const statement = parseStatement(event.src);
				// A statement that throws must not skip every statement after it.
				this.#queue = this.#queue.then(() => this.#do(run, statement)).catch((error: unknown) => this.#o.log?.(`[fast loop] ${error instanceof Error ? error.message : String(error)}`));
			}
		}
	}

	/** Stops the program running and its watchers: a new one starts, fast mode went off or the call ended. */
	stop(): void {
		if (this.#run) this.#run.stopped = true;
		this.#run = undefined;
	}

	async #do(run: Run, statement: Statement | string): Promise<void> {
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
				return this.#step(run, statement.step);
		}
	}

	async #step(run: Run, step: Step): Promise<void> {
		run.lastUntil = step.until;
		if (step.actions.length === 0) {
			if (!(await this.#confirm(step))) return this.#fail(run, step.name, `the screen never showed: ${step.until}`);
			run.steps.push(step.name);
			return;
		}
		const surface = this.#o.surface();
		if (!surface) return this.#fail(run, step.name, "no screen is shared");
		const error = await this.#act(step.actions, surface);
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
		// A finished program already reported its result; a `when` it left watching fails quietly.
		if (!run.finished) this.#o.failed(`step "${step}" did not work: ${why}. Steps that worked: ${run.steps.join(", ") || "none"}.`);
	}
}
