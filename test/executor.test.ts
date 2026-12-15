// bun test test/: ⚡ fast mode's executor (executor.ts) against a scripted screen; no session, no browser.
import { describe, expect, it } from "bun:test";

import { Executor, type Surface } from "../src/executor";
import { parseStatement, ProgramStream, type StepAction } from "../src/program";

const PROGRAM = [
	"Sure, here it is:",
	"```python",
	"# open the composer",
	`step("compose", until="Is a 'New Message' window open?", do=lambda: dom.click("button", "Compose"))`,
	`step("to", "Does the To field show a@b.c?", lambda: dom.fill("textbox", "To", "a@b.c"), timeout_s=2)`,
	`step("say", until="Does the body say 'Hi (there).'?", do=lambda: keys.type("Hi (there).\\n"))`,
	"done()",
	"```",
	"",
].join("\n");

describe("ProgramStream", () => {
	it("cuts a reply streamed a character at a time into its statements, dropping prose and comments", () => {
		const stream = new ProgramStream();
		const events = [...PROGRAM].flatMap(char => stream.feed(char));
		expect(events.map(event => (event.kind === "statement" ? event.src : event.kind))).toEqual([
			"start",
			`step("compose", until="Is a 'New Message' window open?", do=lambda: dom.click("button", "Compose"))`,
			`step("to", "Does the To field show a@b.c?", lambda: dom.fill("textbox", "To", "a@b.c"), timeout_s=2)`,
			`step("say", until="Does the body say 'Hi (there).'?", do=lambda: keys.type("Hi (there).\\n"))`,
			"done()",
			"end",
		]);
	});

	it("hands a statement over when its parentheses close, before its newline arrives", () => {
		const stream = new ProgramStream();
		expect(stream.feed("```python\n")).toEqual([{ kind: "start" }]);
		expect(stream.feed(`step("a", until="b?", do=lambda: keys.press("Enter"))`)).toEqual([{ kind: "statement", src: `step("a", until="b?", do=lambda: keys.press("Enter"))` }]);
	});
});

describe("parseStatement", () => {
	it("reads positional and keyword arguments, lambdas and string escapes", () => {
		expect(parseStatement(`step("to", "Does the To field show a@b.c?", lambda: dom.fill("textbox", "To", "a@b.c"), timeout_s=2)`)).toEqual({
			kind: "step",
			step: { name: "to", until: "Does the To field show a@b.c?", timeoutMs: 2000, action: { kind: "dom.fill", role: "textbox", name: "To", text: "a@b.c" } },
		});
		expect(parseStatement(`step("say", until="Done?", do=lambda: keys.type("a\\nb"))`)).toMatchObject({ step: { action: { kind: "keys.type", text: "a\nb" } } });
		expect(parseStatement(`step("wait", until="Is it loaded?", do=None)`)).toEqual({ kind: "step", step: { name: "wait", until: "Is it loaded?", timeoutMs: 5000 } });
		expect(parseStatement("done()")).toEqual({ kind: "done" });
	});

	it("says why a statement is not one it can run", () => {
		expect(parseStatement(`step("x", until="y?", do=lambda: dexter("draw"))`)).toBe("unknown action dexter");
		expect(parseStatement(`print("hi")`)).toBe("unknown statement print");
	});
});

/** A screen that records what happened, in order; `check` and `sense` answer as scripted. */
function harness(options: { check?: (action: StepAction) => boolean | undefined; sense?: (until: string) => Promise<boolean>; run?: (action: StepAction) => Promise<void> } = {}) {
	const log: string[] = [];
	const waits: { n: number; resolve: () => void }[] = [];
	const record = (line: string) => {
		log.push(line);
		for (const wait of waits.filter(wait => log.length >= wait.n)) wait.resolve();
	};
	/** Resolves once `n` things have happened. */
	const reached = (n: number) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (log.length >= n) resolve();
		else waits.push({ n, resolve });
		return promise;
	};
	const done = Promise.withResolvers<void>();
	const woke = Promise.withResolvers<string>();
	const surface: Surface = {
		run: async action => {
			record(`run ${action.kind}`);
			await options.run?.(action);
		},
		check: async action => options.check?.(action),
	};
	const executor = new Executor({
		surface: () => surface,
		sense: async until => {
			record(`sense ${until}`);
			return options.sense ? options.sense(until) : true;
		},
		wake: text => woke.resolve(text),
		onDone: () => done.resolve(),
	});
	return { log, reached, executor, done: done.promise, woke: woke.promise };
}

describe("Executor", () => {
	it("acts first and runs the next step while Sense is still confirming the last", async () => {
		let answer = Promise.withResolvers<boolean>();
		const { log, reached, executor, done } = harness({ sense: () => answer.promise });
		executor.feed("```python\n");
		executor.feed(`step("a", until="Is A shown?", do=lambda: keys.press("Enter"))\n`);
		executor.feed(`step("b", until="Is B shown?", do=lambda: keys.type("x"))\n`);
		executor.feed("done()\n```");
		await reached(4);
		// Both steps acted while the first Sense answer is still out.
		expect(log).toEqual(["run keys.press", "sense Is A shown?", "run keys.type", "sense Is B shown?"]);
		answer.resolve(true);
		answer = Promise.withResolvers<boolean>();
		answer.resolve(true);
		await done;
		expect(log.at(-1)).toBe("sense Is B shown?");
	});

	it("a step the page says did not work stops the program and wakes the planner with what did", async () => {
		const { log, executor, woke } = harness({ check: action => action.kind !== "dom.fill" });
		executor.feed(PROGRAM);
		expect(await woke).toBe(
			`[fast loop] step "to" did not work: the page does not show it: Does the To field show a@b.c?. Steps that worked: compose. Answer with a new program for the rest of the task.`,
		);
		// The queue settles the stopped program's remaining statements within the turn.
		const settled = Promise.withResolvers<void>();
		setImmediate(settled.resolve);
		await settled.promise;
		expect(log).toEqual(["run dom.click", "run dom.fill"]);
	});

	it("done() asks Sense once more, and a no there wakes the planner instead of finishing", async () => {
		const { log, executor, woke } = harness({ check: () => true, sense: async () => false });
		executor.feed('```python\nstep("a", until="Is A shown?", do=lambda: keys.press("Enter"))\ndone()\n```\n');
		expect(await woke).toContain(`step "done" did not work: the screen does not show: Is A shown?`);
		expect(log).toEqual(["run keys.press", "sense Is A shown?"]);
	});

	it("a new program replaces the running one: the old one's later steps never run", async () => {
		const blocked = Promise.withResolvers<void>();
		const { log, reached, executor, done } = harness({ check: () => true, run: action => (action.kind === "keys.press" ? blocked.promise : Promise.resolve()) });
		executor.feed('```python\nstep("old1", until="A?", do=lambda: keys.press("Enter"))\nstep("old2", until="B?", do=lambda: dom.click("button", "Old"))\ndone()\n```\n');
		await reached(1);
		executor.feed('```python\nstep("new", until="C?", do=lambda: keys.type("new"))\ndone()\n```\n');
		blocked.resolve();
		await done;
		expect(log).toEqual(["run keys.press", "run keys.type", "sense C?"]);
	});
});
