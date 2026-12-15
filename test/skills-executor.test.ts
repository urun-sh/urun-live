// bun test test/: a saved skill called from a program runs through the executor as ordinary blocks (skills.ts, executor.ts).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Executor, type Surface } from "../src/executor";
import type { StepAction } from "../src/program";
import { SkillStore } from "../src/skill-store";
import { SkillLibrary } from "../src/skills";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-exec-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const EMAIL = (to: string, body: string) =>
	[
		"```python",
		`step("compose", until="Is a 'New Message' window open?", do=lambda: dom.click("button", "Compose"))`,
		`step("to", until="Does the To field show ${to}?", do=lambda: dom.fill("textbox", "To", "${to}"))`,
		`step("body", until="Does the body say '${body}'?", do=lambda: dom.fill("textbox", "Message Body", "${body}"))`,
		`done(skill="send_email", about="Send an email in Gmail")`,
		"```",
		"",
	].join("\n");

function harness(run?: (action: StepAction) => Promise<void>) {
	const library = new SkillLibrary(new SkillStore(path.join(dir, "skills")), {});
	const acts: string[] = [];
	let finished = Promise.withResolvers<void>();
	let woke = Promise.withResolvers<string>();
	const surface: Surface = {
		run: async action => {
			acts.push(action.kind === "dom.fill" ? `fill ${action.name}=${action.text}` : action.kind);
			await run?.(action);
		},
		check: async () => true,
	};
	const executor = new Executor({
		surface: () => surface,
		sense: async () => true,
		wake: text => woke.resolve(text),
		onDone: () => finished.resolve(),
		skills: () => library.begin({ app: "mail.google.com" }),
	});
	return {
		library,
		acts,
		executor,
		finished: () => finished.promise,
		woke: () => woke.promise,
		next() {
			finished = Promise.withResolvers<void>();
			woke = Promise.withResolvers<string>();
		},
	};
}

describe("skills in the executor", () => {
	it("saves a finished program, then runs a call of it with new values and counts it as cached", async () => {
		const h = harness();
		h.executor.feed(EMAIL("alex@example.com", "Meet at noon."));
		await h.finished();
		expect(h.library.store.list().map(skill => skill.name)).toEqual(["send_email"]);
		h.next();
		h.acts.length = 0;
		h.executor.feed('```python\nsend_email(to="bo@example.com", message_body="See you.")\ndone()\n```\n');
		await h.finished();
		expect(h.acts).toEqual(["dom.click", "fill To=bo@example.com", "fill Message Body=See you."]);
		expect(h.library.metrics.summary()).toMatchObject({ tasks: 2, cached: 1, share: 0.5 });
		expect(h.library.store.get("send_email")).toMatchObject({ successes: 2, failures: 0 });
	});

	it("a program appended behind a running skill runs after the skill's steps", async () => {
		const gate = Promise.withResolvers<void>();
		let hold = false;
		const h = harness(action => (hold && action.kind === "dom.click" ? gate.promise : Promise.resolve()));
		h.executor.feed(EMAIL("a@b.c", "x"));
		await h.finished();
		h.acts.length = 0;
		hold = true;
		h.executor.feed('```python\nsend_email(to="d@e.f", message_body="y")\n```\n');
		h.executor.feed('```python\nstep("star", until="Is it starred?", do=lambda: keys.press("s"))\ndone()\n```\n');
		await Bun.sleep(5);
		expect(h.acts).toEqual(["dom.click"]);
		h.next();
		gate.resolve();
		await h.finished();
		expect(h.acts).toEqual(["dom.click", "fill To=d@e.f", "fill Message Body=y", "keys.press"]);
	});

	it("cancel() stops the rest of a running skill", async () => {
		const gate = Promise.withResolvers<void>();
		let hold = false;
		const h = harness(action => (hold && action.kind === "dom.click" ? gate.promise : Promise.resolve()));
		h.executor.feed(EMAIL("a@b.c", "x"));
		await h.finished();
		h.acts.length = 0;
		hold = true;
		h.executor.feed('```python\nsend_email(to="d@e.f", message_body="y")\n```\n');
		await Bun.sleep(5);
		h.next();
		h.executor.feed('```python\ncancel()\nstep("other", until="Is it?", do=lambda: keys.press("Escape"))\ndone()\n```\n');
		gate.resolve();
		await h.finished();
		expect(h.acts).toEqual(["dom.click", "keys.press"]);
	});

	it("wakes the planner when a call names no skill or an argument it lacks", async () => {
		const h = harness();
		h.executor.feed('```python\nnope(a="b")\n```\n');
		expect(await h.woke()).toContain('step "nope" did not work: no skill named nope');
		h.next();
		h.executor.feed(EMAIL("a@b.c", "x"));
		await h.finished();
		h.next();
		h.executor.feed('```python\nsend_email(cc="a@b.c")\n```\n');
		expect(await h.woke()).toContain("send_email takes no cc; it takes send_email(to: str = \"a@b.c\", message_body: str = \"x\")");
	});

	it("a failing step of a skill counts against that skill", async () => {
		const h = harness();
		h.executor.feed(EMAIL("a@b.c", "x"));
		await h.finished();
		h.next();
		const failing = new Executor({
			surface: () => ({ run: async () => {}, check: async (action: StepAction) => action.kind !== "dom.fill" }),
			sense: async () => true,
			wake: () => {},
			onDone: () => {},
			skills: () => h.library.begin({ app: "mail.google.com" }),
		});
		failing.feed('```python\nsend_email(to="d@e.f", message_body="y")\n```\n');
		await Bun.sleep(10);
		expect(h.library.store.get("send_email")).toMatchObject({ successes: 1, failures: 1 });
	});
});
