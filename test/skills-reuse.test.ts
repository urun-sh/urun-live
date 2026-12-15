// bun test test/: a module the planner wrote is fired by Sense on a second utterance, with no planner call (module.ts, skills.ts, executor.ts).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Executor, type Surface } from "../src/executor";
import { callSource, fires, questionKey } from "../src/module";
import { SkillStore } from "../src/skill-store";
import { SkillLibrary } from "../src/skills";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-reuse-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const GMAIL = { url: "https://mail.google.com/mail/u/0/#inbox" };

describe("a planner-written module, reused", () => {
	it("is written once with done(ask=), then fired by a Sense answer on the second utterance without the planner", async () => {
		let now = 1_000_000;
		const library = new SkillLibrary(new SkillStore(path.join(dir, "skills")), { now: () => now });
		const acts: string[] = [];
		let ended = Promise.withResolvers<void>();
		const surface: Surface = {
			run: async action => {
				acts.push(action.kind === "dom.click" ? `click ${action.name}` : action.kind);
			},
			check: async () => true,
		};
		const executor = new Executor({ surface: () => surface, sense: async () => true, wake: () => {}, onDone: () => ended.resolve(), skills: () => library.begin(GMAIL) });

		// Utterance 1: nothing is armed yet, so the planner writes the program (a streamed reply, ~3 s) and names it.
		expect(library.armed(GMAIL)).toEqual([]);
		const reply = ['```python', 'step("archive", until="Is the email archived?", do=lambda: dom.click("button", "Archive"))', 'done(skill="archive_email", about="Archive the open email", ask="Is the caller asking to archive this email?")', "```", ""];
		for (const line of reply) {
			now += 1500;
			executor.feed(`${line}\n`);
		}
		await ended.promise;
		expect(acts).toEqual(["click Archive"]);

		// Utterance 2: Sense arms the module for this page and answers its question yes.
		const armed = library.armed(GMAIL);
		expect(armed.map(module => module.name)).toEqual(["archive_email"]);
		const key = questionKey("archive_email");
		const question = armed[0].question;
		expect(key).toBe("m_archive_email");
		if (!question) throw new Error("the module has no question");
		const args = fires(question, { value: true, p: 0.93, top: "true" });
		expect(args).toEqual({});
		acts.length = 0;
		ended = Promise.withResolvers<void>();
		now += 10_000;
		executor.feed(callSource("archive_email", args ?? {}));
		await ended.promise;
		expect(acts).toEqual(["click Archive"]);

		// The second run came from the library: one cached task of two, and the second program cost no planner time.
		const summary = library.metrics.summary();
		expect(summary).toMatchObject({ tasks: 2, cached: 1, share: 0.5 });
		expect(library.store.get("archive_email")).toMatchObject({ successes: 2, failures: 0 });
		expect(summary.savedMsMean).toBeGreaterThan(0);
	});
});
