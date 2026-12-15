// bun test test/: ⚡ fast mode asks the local omp agent for a skill (skill-escalation.ts, skills.ts); no session, no network.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Executor, type Surface } from "../src/executor";
import { type EscalationRequest, Escalator, FAILURE_WINDOW_MS, LEARNING_SAY, skillReadyMessage, skillRequestPrompt } from "../src/skill-escalation";
import { SkillStore } from "../src/skill-store";
import { SkillLibrary } from "../src/skills";

let dir: string;
let clock = 0;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-esc-"));
	clock = 1_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const GMAIL = { url: "https://mail.google.com/mail/u/0/" };

function library(requests?: EscalationRequest[]): SkillLibrary {
	return new SkillLibrary(new SkillStore(path.join(dir, "skills")), { now: () => clock, ...(requests ? { onEscalate: request => requests.push(request) } : {}) });
}

/** What omp writes: the three files of a skill folder. */
function ompWrites(lib: SkillLibrary, name: string, program: string, extra: object = {}): void {
	const folder = path.join(lib.store.dir, name.replaceAll("_", "-"));
	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(path.join(folder, "params.json"), JSON.stringify({ name, params: [], origin: "omp", createdMs: clock, ...extra }));
	fs.writeFileSync(path.join(folder, "program.py"), program);
	fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name.replaceAll("_", "-")}\ndescription: Does ${name}\n---\nUse it.\n`);
}

const GOOD = `step("go", until="Is it open?", do=lambda: keys.press("Enter"))\n`;

describe("Escalator", () => {
	it("asks for the second failure of a step within the window, one request at a time", () => {
		const escalator = new Escalator(() => clock);
		expect(escalator.failed("to", "no such field", ["a"], GMAIL)).toBeUndefined();
		clock += 1000;
		expect(escalator.failed("other", "x", ["a"], GMAIL)).toBeUndefined();
		const request = escalator.failed("to", "no such field", ["a", "b"], GMAIL);
		expect(request).toMatchObject({ kind: "failed", step: "to", why: "no such field", program: ["a", "b"] });
		// Busy until the local agent finishes: a third failure and a `cannot` wait.
		expect(escalator.cannot("book a flight", [], GMAIL)).toBeUndefined();
		escalator.finish();
		expect(escalator.cannot("book a flight", [], GMAIL)).toMatchObject({ kind: "cannot", task: "book a flight" });
	});

	it("forgets a failure after the window, and a stuck request after five minutes", () => {
		const escalator = new Escalator(() => clock);
		escalator.failed("to", "x", [], GMAIL);
		clock += FAILURE_WINDOW_MS + 1;
		expect(escalator.failed("to", "x", [], GMAIL)).toBeUndefined();
		expect(escalator.cannot("a", [], GMAIL)).toBeDefined();
		expect(escalator.cannot("b", [], GMAIL)).toBeUndefined();
		clock += 5 * 60_000 + 1;
		expect(escalator.cannot("b", [], GMAIL)).toBeDefined();
	});

	it("keeps steps of different skills and different sites apart", () => {
		const escalator = new Escalator(() => clock);
		escalator.failed("to", "x", [], GMAIL, "send_email");
		expect(escalator.failed("to", "x", [], GMAIL)).toBeUndefined();
		expect(escalator.failed("to", "x", [], { url: "https://example.org/" })).toBeUndefined();
		expect(escalator.failed("to", "x", [], GMAIL, "send_email")).toMatchObject({ skill: "send_email" });
	});
});

describe("the request and the answer", () => {
	it("tells omp where to write, in what format, with the planner's program and the language", () => {
		const prompt = skillRequestPrompt({ kind: "failed", task: 'the step "to" keeps failing', step: "to", why: "no such field", program: [`step("to", until="x?", do=lambda: dom.fill("textbox", "To", "a"))`], skill: "send_email", ctx: GMAIL }, "/h/skills", ["send_email(to: str)"]);
		expect(prompt).toContain("/h/skills/<name with - for _>/");
		expect(prompt).toContain("no such field");
		expect(prompt).toContain("a step of the saved skill send_email");
		expect(prompt).toContain("Repair send_email");
		expect(prompt).toContain("- send_email(to: str)");
		expect(prompt).toContain("dom.fill(role, name, text)");
		expect(prompt).toContain("urun_live_skill");
	});

	it("tells the planner what landed, whether it already ran, or that nothing did", () => {
		expect(skillReadyMessage(["archive(label: str)"], false, "")).toBe("[fast loop] the local agent wrote: archive(label: str). Call it to continue the task.");
		expect(skillReadyMessage(["archive()"], true, "")).toContain("already ran once and worked");
		expect(skillReadyMessage([], false, "the page needs a login")).toContain("could not write a skill: the page needs a login");
	});
});

describe("the library escalates", () => {
	it("learn(task=) asks once, says so, and its program is not saved as a skill", () => {
		const requests: EscalationRequest[] = [];
		const lib = library(requests);
		const log = lib.begin(GMAIL);
		log.statement(`step("a", until="Is it open?", do=lambda: keys.press("Enter"))`);
		log.statement(`learn(task="forward the thread to my boss")`);
		const expansion = log.expand("learn", { task: "forward the thread to my boss" });
		expect(expansion).toEqual({ statements: [{ src: `answer("${LEARNING_SAY}")`, skill: "learn" }], used: [] });
		log.statement("done()");
		expect(log.finish()?.saved).toBeUndefined();
		expect(requests).toEqual([{ kind: "cannot", task: "forward the thread to my boss", program: [`step("a", until="Is it open?", do=lambda: keys.press("Enter"))`, `learn(task="forward the thread to my boss")`], ctx: GMAIL }]);
		expect(lib.store.list()).toEqual([]);
		expect(lib.begin(GMAIL).expand("learn", {})).toEqual({ error: expect.stringContaining("learn needs a task") });
	});

	it("without a listener learn says it cannot, and a later request is not blocked", () => {
		const lib = library();
		const expansion = lib.begin(GMAIL).expand("learn", { task: "x" });
		expect(expansion).toMatchObject({ statements: [{ src: expect.stringContaining("can't learn") }] });
		expect(lib.escalator.active).toBeUndefined();
	});

	it("a step that fails twice, in two programs, asks to repair the skill that wrote it", () => {
		const requests: EscalationRequest[] = [];
		const lib = library(requests);
		const body = [`step("to", until="Does the To field show a@b.c?", do=lambda: dom.fill("textbox", "To", "a@b.c"))`];
		const first = lib.begin(GMAIL);
		for (const line of [...body, "done()"]) first.statement(line);
		first.finish();
		const name = lib.store.list()[0].name;
		const failing = () => {
			const log = lib.begin(GMAIL);
			log.statement(`${name}()`);
			log.expand(name, {});
			return log.fail("to", "the page does not show it");
		};
		failing();
		expect(requests).toEqual([]);
		clock += 5000;
		failing();
		expect(requests).toMatchObject([{ kind: "failed", step: "to", why: "the page does not show it", skill: name }]);
		expect(lib.store.get(name)).toMatchObject({ failures: 2 });
	});
});

describe("a skill omp wrote", () => {
	it("is inspected, used once it checks out, and reported as changed", () => {
		const lib = library();
		const before = lib.snapshot();
		ompWrites(lib, "close_tab", GOOD);
		ompWrites(lib, "broken_one", `step("a", until="x?", do=lambda: nope.nothing())\n`);
		ompWrites(lib, "loop_a", "loop_b()\n");
		ompWrites(lib, "loop_b", "loop_a()\n");
		fs.mkdirSync(path.join(lib.store.dir, "half-done"));
		fs.writeFileSync(path.join(lib.store.dir, "half-done", "program.py"), GOOD);
		expect(lib.inspect("close_tab")).toBe("ok: close_tab()");
		expect(lib.inspect("broken_one")).toContain("unknown action nope.nothing");
		expect(lib.inspect("loop_a")).toContain("calls itself");
		expect(lib.inspect("half_done")).toContain("missing");
		expect(lib.inspect("nope")).toContain("no skill folder nope");
		// Only what checks out is offered to the planner and armed.
		expect(lib.skills().map(skill => skill.name)).toEqual(["close_tab"]);
		expect(lib.promptSection(GMAIL)).toContain("close_tab()");
		expect(lib.promptSection(GMAIL)).not.toContain("broken_one");
		expect(lib.changedSince(before)).toEqual(["close_tab()"]);
		// Repairing a skill (same name, new program) counts as changed.
		const mid = lib.snapshot();
		ompWrites(lib, "close_tab", `step("go", until="Is it shut?", do=lambda: keys.press("Control+w"))\n`);
		expect(lib.changedSince(mid)).toEqual(["close_tab()"]);
		expect(lib.changedSince(lib.snapshot())).toEqual([]);
	});
});

describe("learn in the executor", () => {
	it("shows the caller the line, asks omp once, and the program ends", async () => {
		const requests: EscalationRequest[] = [];
		const lib = library(requests);
		const acts: string[] = [];
		const done = Promise.withResolvers<void>();
		const surface: Surface = {
			run: async action => {
				acts.push(action.kind === "overlay" ? `overlay ${JSON.stringify(action)}` : action.kind);
			},
			check: async () => true,
		};
		const executor = new Executor({ surface: () => surface, sense: async () => true, wake: () => {}, onDone: () => done.resolve(), skills: () => lib.begin(GMAIL) });
		executor.feed('```python\nlearn(task="forward the thread")\ndone()\n```\n');
		await done.promise;
		expect(acts).toHaveLength(1);
		expect(acts[0]).toContain(LEARNING_SAY);
		expect(requests).toMatchObject([{ kind: "cannot", task: "forward the thread" }]);
		expect(lib.metrics.summary()).toMatchObject({ tasks: 1, cached: 0 });
	});
});
