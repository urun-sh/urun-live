// bun test test/: ⚡ fast mode's executor (executor.ts) against a scripted screen; no session, no browser.
import { describe, expect, it } from "bun:test";

import { Executor, type Surface } from "../src/executor";
import { Marks, parseStatement, ProgramStream, type StepAction } from "../src/program";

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

	it("hands a do-first step's do over when the comma after it arrives, not at commas inside it", () => {
		const stream = new ProgramStream();
		const src = `step("box", do=lambda: [keys.press("r"), pointer.drag(1, 2, 3, 4)], until="Is a box, drawn?")`;
		const events = [..."```python\n" + src].flatMap(char => stream.feed(char));
		expect(events).toEqual([{ kind: "start" }, { kind: "do", src: `do=lambda: [keys.press("r"), pointer.drag(1, 2, 3, 4)]` }, { kind: "statement", src }]);
	});
});

describe("parseStatement", () => {
	it("reads positional and keyword arguments, lambdas and string escapes", () => {
		expect(parseStatement(`step("to", "Does the To field show a@b.c?", lambda: dom.fill("textbox", "To", "a@b.c"), timeout_s=2)`)).toEqual({
			kind: "step",
			step: { name: "to", until: "Does the To field show a@b.c?", timeoutMs: 2000, actions: [{ kind: "dom.fill", role: "textbox", name: "To", text: "a@b.c" }] },
		});
		expect(parseStatement(`step("say", until="Done?", do=lambda: keys.type("a\\nb"))`)).toMatchObject({ step: { actions: [{ kind: "keys.type", text: "a\nb" }] } });
		expect(parseStatement(`step("wait", until="Is it loaded?", do=None)`)).toEqual({ kind: "step", step: { name: "wait", until: "Is it loaded?", timeoutMs: 5000, actions: [] } });
		// An empty lambda does nothing: the step only waits for its until, and the line still runs.
		expect(parseStatement(`step("wait", do=lambda: , until="Is it loaded?")`)).toEqual({ kind: "step", step: { name: "wait", until: "Is it loaded?", timeoutMs: 5000, actions: [] } });
		expect(parseStatement(`step("trash", until="Is the 'report.txt' icon gone from the desktop?", do=lambda: dexter('Drag the "report.txt" icon onto the "Trash" icon'))`)).toMatchObject({
			step: { actions: [{ kind: "dexter", instruction: 'Drag the "report.txt" icon onto the "Trash" icon' }] },
		});
		expect(parseStatement("done()")).toEqual({ kind: "done" });
		expect(parseStatement("cancel()")).toEqual({ kind: "cancel" });
	});

	it("reads a list of actions, booleans, and the overlay, pointer and format actions", () => {
		expect(parseStatement(`step("u", until="Is 'Skydive' underlined?", do=lambda: [dom.format("textbox", "Message Body", "Skydive", underline=True), pointer.drag(10, 20, 30.5, -4)])`)).toMatchObject({
			step: {
				actions: [
					{ kind: "dom.format", role: "textbox", name: "Message Body", text: "Skydive", style: { underline: true } },
					{ kind: "pointer.drag", x1: 10, y1: 20, x2: 30.5, y2: -4 },
				],
			},
		});
		expect(parseStatement(`repeat("play", until="Is the game over?", do=lambda: [keys.press("ArrowLeft"), keys.press("ArrowDown")], every_s=0.2)`)).toMatchObject({ kind: "repeat", everyMs: 200, step: { timeoutMs: 30_000 } });
		expect(parseStatement(`when("win", event="Is Luke winning?", do=lambda: answer("Luke wins"))`)).toEqual({
			kind: "when",
			step: { name: "win", until: "Is Luke winning?", timeoutMs: 120_000, actions: [{ kind: "overlay", op: { op: "text", id: "answer", text: "Luke wins", x: 960, y: 80 } }] },
		});
		expect(parseStatement(`overlay.checklist("ideas", ["red hand", "dot"], x=100)`)).toEqual({ kind: "act", actions: [{ kind: "overlay", op: { op: "checklist", id: "ideas", items: ["red hand", "dot"], x: 100 } }] });
		expect(parseStatement(`overlay.text("a", color="red")`)).toEqual({ kind: "act", actions: [{ kind: "overlay", op: { op: "text", id: "a", color: "red" } }] });
	});

	it("says why a statement is not one it can run", () => {
		expect(parseStatement(`step("x", until="y?", do=lambda: mouse.click(10, 20))`)).toBe("unknown action mouse.click");
		expect(parseStatement(`print("hi")`)).toBe("unknown action print");
		expect(parseStatement(`keys.press("Enter")`)).toBe("keys.press must be inside a step");
		expect(parseStatement(`dom.format("textbox", "Body", "x")`)).toBe("dom.format needs a style");
		expect(parseStatement(`overlay.box("b", 1, 2, 3)`)).toBe("overlay.box h must be a number");
	});
});

describe("Marks", () => {
	it("keeps an overlay's text when only its style changes, and clears it", () => {
		const marks = new Marks();
		expect(marks.apply({ op: "text", id: "a", text: "Yes", x: 960, y: 80 })).toEqual([{ id: "a", shape: "text", text: "Yes", x: 960, y: 80 }]);
		expect(marks.apply({ op: "text", id: "a", color: "red" })).toEqual([{ id: "a", shape: "text", text: "Yes", x: 960, y: 80, style: { color: "red" } }]);
		expect(marks.apply({ op: "text", id: "a", size: 96 })).toEqual([{ id: "a", shape: "text", text: "Yes", x: 960, y: 80, style: { color: "red", size: 96 } }]);
		expect(marks.apply({ op: "clear", id: "a" })).toEqual([{ id: "a", shape: "clear" }]);
		expect(() => marks.apply({ op: "text", id: "a", color: "blue" })).toThrow("needs text");
	});

	it("draws a checklist one line per item, ticks an item, and clear('all') removes everything", () => {
		const marks = new Marks();
		expect(marks.apply({ op: "checklist", id: "c", items: ["one", "two"], x: 10, y: 100 }).map(mark => mark.text)).toEqual(["☐ one", "☐ two"]);
		expect(marks.apply({ op: "check", id: "c", index: 1 })).toEqual([{ id: "c.1", shape: "text", x: 10, y: 144, text: "☑ two" }]);
		marks.apply({ op: "box", id: "b", x: 1, y: 2, w: 3, h: 4 });
		expect(marks.apply({ op: "clear", id: "all" }).map(mark => mark.id)).toEqual(["c.0", "c.1", "b"]);
		expect(() => marks.apply({ op: "check", id: "c", index: 0 })).toThrow("no checklist");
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
	it("a do-first step acts the moment its do is complete, before its until arrives, and acts once", async () => {
		const { log, reached, executor, done } = harness({ check: () => true });
		executor.feed('```python\nstep("a", do=lambda: keys.press("Enter"), ');
		await reached(1);
		expect(log).toEqual(["run keys.press"]);
		executor.feed('until="Is A shown?")\ndone()\n```\n');
		await done;
		expect(log).toEqual(["run keys.press", "sense Is A shown?"]);
	});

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

	it("programs are continuous: a new program runs after the one running", async () => {
		const blocked = Promise.withResolvers<void>();
		const { log, reached, executor } = harness({ check: () => true, run: action => (action.kind === "keys.press" ? blocked.promise : Promise.resolve()) });
		executor.feed('```python\nstep("old1", until="A?", do=lambda: keys.press("Enter"))\nstep("old2", until="B?", do=lambda: dom.click("button", "Old"))\ndone()\n```\n');
		await reached(1);
		executor.feed('```python\nstep("new", until="C?", do=lambda: keys.type("new"))\ndone()\n```\n');
		blocked.resolve();
		await reached(5);
		expect(log).toEqual(["run keys.press", "run dom.click", "sense B?", "run keys.type", "sense C?"]);
	});

	it("a program that opens with cancel() stops the running one: its later steps never run", async () => {
		const blocked = Promise.withResolvers<void>();
		const { log, reached, executor, done } = harness({ check: () => true, run: action => (action.kind === "keys.press" ? blocked.promise : Promise.resolve()) });
		executor.feed('```python\nstep("old1", until="A?", do=lambda: keys.press("Enter"))\nstep("old2", until="B?", do=lambda: dom.click("button", "Old"))\ndone()\n```\n');
		await reached(1);
		executor.feed('```python\ncancel()\nstep("new", until="C?", do=lambda: keys.type("new"))\ndone()\n```\n');
		blocked.resolve();
		await done;
		expect(log).toEqual(["run keys.press", "run keys.type", "sense C?"]);
	});

	it("runs a step's list of actions in order and bare overlays with no check", async () => {
		const { log, reached, executor } = harness({ check: () => true });
		executor.feed('```python\nanswer("On it.")\nstep("a", until="A?", do=lambda: [keys.press("Enter"), overlay.box("b", 1, 2, 3, 4)])\ndone()\n```\n');
		await reached(4);
		expect(log).toEqual(["run overlay", "run keys.press", "run overlay", "sense A?"]);
	});

	it("repeat runs its actions until Sense says yes; when acts once on its event and outlives done()", async () => {
		let presses = 0;
		let finished = false;
		const typed = Promise.withResolvers<void>();
		const { log, executor, done } = harness({
			check: () => true,
			run: async action => {
				if (action.kind === "keys.press") presses++;
				if (action.kind === "keys.type") typed.resolve();
			},
			sense: async until => (until === "Over?" ? presses >= 3 : until === "Event?" ? finished : true),
		});
		executor.feed('```python\nwhen("w", event="Event?", do=lambda: keys.type("seen"))\nrepeat("r", until="Over?", do=lambda: keys.press("ArrowLeft"), every_s=0.01)\ndone()\n```\n');
		// done() runs only once the repeat ended on Sense's yes.
		await done;
		const pressed = presses;
		expect(pressed).toBeGreaterThanOrEqual(3);
		expect(log).not.toContain("run keys.type");
		finished = true;
		await typed.promise;
		expect(presses).toBe(pressed);
		expect(log.filter(line => line === "run keys.type")).toEqual(["run keys.type"]);
	});
});
