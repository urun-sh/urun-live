// bun test test/: ⚡ fast mode's program library (skills.ts, skill-store.ts); no session, no network.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AFTER_MS, callSource, fires, type ModuleDef, type ModuleQuestion, questionKey } from "../src/module";
import { parseStatement } from "../src/program";
import { parseModuleDef, SkillStore } from "../src/skill-store";
import { fillTemplate, parseSkillCall, signature, SkillLibrary } from "../src/skills";

let dir: string;
let clock = 0;
let warnings: string[];

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-test-"));
	clock = 1_000_000;
	warnings = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function library(): SkillLibrary {
	return new SkillLibrary(new SkillStore(path.join(dir, "skills"), line => warnings.push(line)), { now: () => clock });
}

const GMAIL = { app: "mail.google.com", url: "https://mail.google.com/mail/u/0/" };

/** The planner writes a program a statement at a time; each takes `gapMs` to write. */
function run(lib: SkillLibrary, lines: string[], ctx = GMAIL, gapMs = 1500) {
	const log = lib.begin(ctx);
	for (const line of lines) {
		clock += gapMs;
		log.statement(line);
	}
	return log;
}

const EMAIL = (to: string, subject: string, body: string) => [
	`step("compose", until="Is a 'New Message' compose window open?", do=lambda: dom.click("button", "Compose"))`,
	`step("to", until="Does the To field show ${to}?", do=lambda: dom.fill("textbox", "To", "${to}"))`,
	`step("subject", until="Does the Subject field show ${subject}?", do=lambda: dom.fill("textbox", "Subject", "${subject}"))`,
	`step("body", until="Does the message body say '${body}'?", do=lambda: dom.fill("textbox", "Message Body", "${body}"))`,
	'answer("Send it? Say yes to send.")',
	"done()",
];

describe("fillTemplate", () => {
	it("escapes a value for the quote it lands in, and writes a bare one as a literal of its type", () => {
		expect(fillTemplate(`dom.fill("textbox", "To", "{{v}}")`, { v: 'say "hi"\nbye\\' })).toBe(`dom.fill("textbox", "To", "say \\"hi\\"\\nbye\\\\")`);
		expect(fillTemplate(`x('{{v}}')`, { v: "it's" })).toBe(`x('it\\'s')`);
		expect(fillTemplate("pointer.click({{x}}, {{y}}) {{on}} {{s}}", { x: 3, y: 4.5, on: false, s: "a" })).toBe('pointer.click(3, 4.5) False "a"');
		expect(() => fillTemplate("{{nope}}", {})).toThrow("no value for {{nope}}");
	});

	it("round-trips a value through the program reader", () => {
		const value = 'a "b" \'c\' \\ d\n e';
		const filled = fillTemplate(`keys.type("{{v}}")`, { v: value });
		expect(parseStatement(`step("t", until="Done?", do=lambda: ${filled})`)).toMatchObject({ step: { actions: [{ kind: "keys.type", text: value }] } });
	});
});

describe("parseSkillCall", () => {
	it("reads keyword calls of skills only", () => {
		expect(parseSkillCall(`send_email(to="a@b.c", count=2, urgent=True)`)).toEqual({ name: "send_email", args: { to: "a@b.c", count: 2, urgent: true } });
		expect(parseSkillCall(`step("a", until="b?")`)).toBeUndefined();
		expect(parseSkillCall(`dom.click("button", "x")`)).toBeUndefined();
		expect(parseSkillCall(`done()`)).toBeUndefined();
		expect(parseSkillCall(`send_email("a@b.c")`)).toContain("keyword arguments only");
		expect(parseSkillCall(`send_email(to=oops)`)).toContain("expected a string");
	});
});

describe("SkillStore", () => {
	const def: ModuleDef = { name: "open_inbox", description: "Open the inbox", params: [], body: [`step("inbox", until="Is the inbox open?", do=lambda: dom.click("link", "Inbox"))`], origin: "hand", createdMs: 1 };

	/** What omp writes when it makes a skill by hand: three files in a folder. */
	function ompWrites(root: string, folder: string, name: string, description: string, program: string): void {
		fs.mkdirSync(path.join(root, folder), { recursive: true });
		fs.writeFileSync(path.join(root, folder, "params.json"), JSON.stringify({ name, params: [], origin: "omp", createdMs: 5 }));
		fs.writeFileSync(path.join(root, folder, "program.py"), program);
		fs.writeFileSync(path.join(root, folder, "SKILL.md"), `---\nname: ${folder}\ndescription: ${description}\n---\nUse it.\n`);
	}

	it("writes one folder per skill that omp can list, keeps stats apart, and sees a folder another process wrote", () => {
		const root = path.join(dir, "s");
		const store = new SkillStore(root, line => warnings.push(line));
		expect(store.list()).toEqual([]);
		expect(store.save(def)).toBeUndefined();
		expect(store.save(def)).toContain("exists");
		expect(fs.readdirSync(path.join(root, "open-inbox")).sort()).toEqual(["SKILL.md", "params.json", "program.py"]);
		const md = fs.readFileSync(path.join(root, "open-inbox", "SKILL.md"), "utf8");
		expect(md).toStartWith('---\nname: open-inbox\ndescription: "Open the inbox"\n---\n');
		expect(md).toContain("`open_inbox()`");
		store.record("open_inbox", true, 10);
		store.record("open_inbox", false, 20);
		expect(store.get("open_inbox")).toMatchObject({ successes: 1, failures: 1, lastUsedMs: 20, body: def.body });
		expect(fs.readFileSync(path.join(root, "open-inbox", "params.json"), "utf8")).not.toContain("successes");

		// omp writes a skill into the directory.
		ompWrites(root, "close-tab", "close_tab", "Close the tab", `# close it\nstep("c", until="Is the tab gone?",\n\tdo=lambda: keys.press("Control+w"))\n`);
		const listed = store.list().map(skill => skill.name);
		expect(listed).toEqual(["close_tab", "open_inbox"]);
		expect(store.get("close_tab")?.body).toEqual([`step("c", until="Is the tab gone?",\n\tdo=lambda: keys.press("Control+w"))`]);
		// A new store (another run) sees the same counts.
		expect(new SkillStore(root).get("open_inbox")?.successes).toBe(1);
		store.remove("close_tab");
		expect(store.list().map(skill => skill.name)).toEqual(["open_inbox"]);
	});

	it("skips folders that are not skills and says why, once", () => {
		const root = path.join(dir, "s");
		const store = new SkillStore(root, line => warnings.push(line));
		ompWrites(root, "step", "step", "x", `step("a", until="b?", do=None)\n`);
		ompWrites(root, "liar", "other", "x", `step("a", until="b?", do=None)\n`);
		ompWrites(root, "good", "good", "Fine", `step("a", until="b?", do=None)\n`);
		fs.mkdirSync(path.join(root, "broken"));
		fs.writeFileSync(path.join(root, "broken", "params.json"), "{nope");
		fs.writeFileSync(path.join(root, "broken", "program.py"), "");
		fs.writeFileSync(path.join(root, "broken", "SKILL.md"), "no frontmatter");
		fs.mkdirSync(path.join(root, "notes"));
		expect(store.list().map(skill => skill.name)).toEqual(["good"]);
		store.list();
		expect(warnings).toHaveLength(3);
		expect(warnings.join("\n")).toContain("grammar");
		expect(store.save({ ...def, name: "Bad Name" })).toContain("name");
	});
});

describe("recording", () => {
	it("saves a confirmed program as a skill whose typed text became params, and replays it with other values", () => {
		const lib = library();
		const log = run(lib, EMAIL("alex@example.com", "Lunch", "Meet at noon."));
		const finished = log.finish();
		expect(finished?.saved).toBe("mail_google_com_compose_to_subject");
		const skill = lib.store.get("mail_google_com_compose_to_subject");
		expect(skill).toMatchObject({ origin: "recorded", app: "mail.google.com", url: "https://mail.google.com/mail/u/0/", authoredMs: 6 * 1500 });
		expect(skill?.params).toEqual([
			{ name: "to", type: "string", default: "alex@example.com" },
			{ name: "subject", type: "string", default: "Lunch" },
			{ name: "message_body", type: "string", default: "Meet at noon." },
		]);
		expect(skill?.body[1]).toBe(`step("to", until="Does the To field show {{to}}?", do=lambda: dom.fill("textbox", "To", "{{to}}"))`);
		expect(skill?.body).not.toContain("done()");

		const out = lib.expand("mail_google_com_compose_to_subject", { to: "bo@example.com", subject: "Hi", message_body: "See 'you'." });
		if ("error" in out) throw new Error(out.error);
		expect(out.statements.map(statement => parseStatement(statement.src))).toEqual(EMAIL("bo@example.com", "Hi", "See \\'you\\'.").slice(0, 5).map(src => parseStatement(src)));
	});

	it("takes the same program with other values for the skill it already is, not a new one", () => {
		const lib = library();
		run(lib, EMAIL("alex@example.com", "Lunch", "Meet at noon.")).finish();
		const again = run(lib, EMAIL("cy@example.com", "Dinner", "Eight.")).finish();
		expect(again?.saved).toBeUndefined();
		expect(lib.store.list()).toHaveLength(1);
		expect(lib.store.list()[0].successes).toBe(2);
	});

	it("keeps a value that is part of another whole in a step's question, so two runs are one skill", () => {
		const lib = library();
		run(lib, EMAIL("alex@example.com", "Lunch at noon", "Lunch at noon.")).finish();
		expect(lib.store.get(lib.store.list()[0].name)?.body[3]).toBe(`step("body", until="Does the message body say '{{message_body}}'?", do=lambda: dom.fill("textbox", "Message Body", "{{message_body}}"))`);
		expect(run(lib, EMAIL("cy@example.com", "Running late", "I am late.")).finish()?.saved).toBeUndefined();
		expect(lib.store.list()).toHaveLength(1);
	});

	it("does not save what was not confirmed, only labels the screen, or only calls a skill", () => {
		const lib = library();
		const stopped = run(lib, EMAIL("a@b.c", "x", "y").slice(0, 2));
		stopped.fail("to");
		expect(lib.store.list()).toEqual([]);
		expect(run(lib, ['overlay.text("t", "Hi", x=10, y=10)', "done()"]).finish()?.saved).toBeUndefined();
		expect(lib.store.list()).toEqual([]);

		run(lib, EMAIL("alex@example.com", "Lunch", "Meet at noon."), GMAIL).finish();
		const name = lib.store.list()[0].name;
		const reuse = run(lib, [`${name}(to="x@y.z", subject="S", message_body="B")`, "done()"], GMAIL, 400).finish();
		expect(reuse?.saved).toBeUndefined();
		expect(lib.store.list()).toHaveLength(1);
		expect(lib.store.get(name)?.successes).toBe(2);
	});

	it("names a skill and describes it when the planner closes with done(skill=, about=)", () => {
		const lib = library();
		const lines = EMAIL("alex@example.com", "Lunch", "Meet at noon.");
		lines[lines.length - 1] = `done(skill="send_email", about="Send an email in Gmail")`;
		expect(run(lib, lines).finish()?.saved).toBe("send_email");
		expect(lib.store.get("send_email")?.description).toBe("Send an email in Gmail");
		// A second, different program asking for the same name gets the next free one.
		const other = [`step("star", until="Is the first mail starred?", do=lambda: dom.click("button", "Star"))`, `done(skill="send_email")`];
		expect(run(lib, other).finish()?.saved).toBe("send_email_2");
	});

	it("saves a program that calls a skill and adds steps as a new skill that calls the old one", () => {
		const lib = library();
		const lines = EMAIL("alex@example.com", "Lunch", "Meet at noon.");
		lines[lines.length - 1] = `done(skill="send_email")`;
		run(lib, lines).finish();
		const extended = [
			`send_email(to="alex@example.com", subject="Lunch", message_body="Meet at noon.")`,
			`step("star", until="Is the draft starred?", do=lambda: dom.click("button", "Star"))`,
			`done(skill="send_and_star")`,
		];
		expect(run(lib, extended, GMAIL, 400).finish()?.saved).toBe("send_and_star");
		const skill = lib.store.get("send_and_star");
		expect(skill?.body[0]).toBe(`send_email(to="{{to}}", subject="{{subject}}", message_body="{{message_body}}")`);
		const out = lib.expand("send_and_star", { to: "z@z.z", subject: "S", message_body: "B" });
		if ("error" in out) throw new Error(out.error);
		expect(out.statements.map(s => s.skill)).toEqual(["send_email", "send_email", "send_email", "send_email", "send_email", "send_and_star"]);
		expect(lib.store.get("send_email")?.successes).toBe(2);
	});
});

describe("expansion", () => {
	const hand = (name: string, body: string[], params: ModuleDef["params"] = []): ModuleDef => ({ name, description: `does ${name}`, params, body, origin: "hand", createdMs: 1 });

	it("binds params with defaults and the types the planner is likely to write", () => {
		const lib = library();
		lib.store.save(
			hand("zoom", [`step("zoom", until="Is it at {{pct}} percent?", do=lambda: keys.type("{{pct}}"))`, `step("w", until="Is wrap {{wrap}}?", do=lambda: keys.type("{{label}}"))`], [
				{ name: "pct", type: "number" },
				{ name: "wrap", type: "boolean", default: true },
				{ name: "label", type: "string", default: "x" },
			]),
		);
		const out = lib.expand("zoom", { pct: "150" });
		if ("error" in out) throw new Error(out.error);
		expect(out.statements[0].src).toContain("at 150 percent");
		expect(out.statements[1].src).toContain("Is wrap True?");
		expect(lib.expand("zoom", {})).toEqual({ error: expect.stringContaining("needs pct: zoom(pct: float, wrap: bool = True, label: str = \"x\")") });
		expect(lib.expand("zoom", { pct: "lots" })).toEqual({ error: "zoom: pct must be a number" });
		expect(lib.expand("zoom", { pct: 1, extra: 1 })).toEqual({ error: expect.stringContaining("takes no extra") });
		expect(lib.expand("nothing", {})).toEqual({ error: "no skill named nothing" });
	});

	it("refuses cycles and skills nested too deep", () => {
		const lib = library();
		lib.store.save(hand("ping", [`pong()`]));
		lib.store.save(hand("pong", [`ping()`]));
		expect(lib.expand("ping", {})).toEqual({ error: expect.stringContaining("calls itself (ping -> pong -> ping)") });
		for (let i = 0; i < 6; i++) lib.store.save(hand(`level${i}`, [i === 5 ? `step("a", until="Ok?", do=lambda: keys.press("Enter"))` : `level${i + 1}()`]));
		expect(lib.expand("level0", {})).toEqual({ error: expect.stringContaining("nest more than 4") });
		expect(lib.expand("level2", {})).toMatchObject({ statements: [{ skill: "level5" }] });
	});

	it("checks a skill written by hand or by omp before it is saved", () => {
		const lib = library();
		expect(lib.check(hand("ok_one", [`step("a", until="Ok?", do=lambda: keys.press("Enter"))`]))).toBeUndefined();
		expect(lib.check(hand("bad_one", [`step("a", until="Ok?", do=lambda: nope.click(1))`]))).toContain("does not parse");
		expect(lib.check(hand("ends", [`step("a", until="Ok?", do=lambda: keys.press("Enter"))`, "done()"]))).toContain("has a done() line");
		expect(lib.check(hand("calls", [`missing()`]))).toContain("no skill named missing");
		expect(lib.check(hand("loop", [`loop()`]))).toContain("calls itself");
		expect(lib.check(hand("typo", [`step("a", until="Ok {{missing}}?", do=None)`]))).toContain("no value for {{missing}}");
	});
});

describe("ranking and the prompt", () => {
	it("offers the top skills for the screen and the words, as signatures with their one line", () => {
		const lib = library();
		const mail = (name: string, description: string, app?: string): ModuleDef => ({
			name,
			description,
			params: [{ name: "to", type: "string" }],
			body: [`step("s", until="Ok?", do=lambda: dom.fill("textbox", "To", "{{to}}"))`],
			...(app ? { app } : {}),
			origin: "hand",
			createdMs: 1,
		});
		lib.store.save(mail("send_email", "Send an email", "google.com"));
		lib.store.save(mail("book_flight", "Book a flight", "airline.example"));
		lib.store.save(mail("find_file", "Find a file by name"));
		lib.store.save(mail("flaky", "Flaky one", "mail.google.com"));
		for (let i = 0; i < 4; i++) lib.store.record("flaky", false, clock);

		const ctx = { url: "https://mail.google.com/mail/u/0/#inbox" };
		expect(lib.rank(ctx).map(skill => skill.name)).toEqual(["send_email", "find_file"]);
		expect(lib.rank({ ...ctx, utterance: "please find the file called notes" }, 1).map(skill => skill.name)).toEqual(["find_file"]);
		expect(lib.rank({ app: "airline.example" }).map(skill => skill.name)).toEqual(["book_flight", "find_file"]);
		expect(lib.rank({}).map(skill => skill.name)).toEqual(["find_file"]);
		expect(lib.promptSection(ctx)).toBe(
			["Saved skills for this screen. When one does what the caller asked, your whole program is its call and done(), with no steps written out: it runs as ordinary steps, so you may add steps after it or cancel() it. Write the steps yourself only when none of them does the task:", "- send_email(to: str) — Send an email", "- find_file(to: str) — Find a file by name"].join("\n"),
		);
		expect(lib.promptSection({ app: "nowhere.example" })).toContain("find_file");
		expect(new SkillLibrary(new SkillStore(path.join(dir, "empty"))).promptSection(ctx)).toBe("");
		expect(lib.candidates(ctx)).toEqual([
			{ name: "send_email", description: "Send an email" },
			{ name: "find_file", description: "Find a file by name" },
		]);
		expect(signature({ name: "f", params: [{ name: "a", type: "number", default: 2 }, { name: "b", type: "string" }] })).toBe("f(b: str, a: float = 2)");
	});

	it("prefers a skill that worked and was used lately", () => {
		const lib = library();
		for (const name of ["aa_one", "bb_two"]) {
			lib.store.save({ name, description: "same", params: [], body: [`step("s", until="Ok?", do=lambda: keys.press("Enter"))`], origin: "hand", createdMs: 1 });
		}
		expect(lib.rank({}).map(skill => skill.name)).toEqual(["aa_one", "bb_two"]);
		lib.store.record("bb_two", true, clock);
		lib.store.record("bb_two", true, clock);
		expect(lib.rank({}).map(skill => skill.name)).toEqual(["bb_two", "aa_one"]);
	});
});

describe("failures and metrics", () => {
	it("blames the skill that wrote the failing step, not the fresh steps around it", () => {
		const lib = library();
		const lines = EMAIL("a@b.c", "S", "B");
		lines[lines.length - 1] = `done(skill="send_email")`;
		run(lib, lines).finish();
		const log = lib.begin(GMAIL);
		log.statement(`send_email(to="x@y.z", subject="S", message_body="B")`);
		const out = log.expand("send_email", { to: "x@y.z", subject: "S", message_body: "B" });
		expect("error" in out).toBe(false);
		log.statement(`step("extra", until="Is it extra?", do=None)`);
		log.fail("extra");
		expect(lib.store.get("send_email")).toMatchObject({ successes: 1, failures: 0 });
		const second = lib.begin(GMAIL);
		second.expand("send_email", { to: "x@y.z", subject: "S", message_body: "B" });
		second.fail("subject");
		expect(lib.store.get("send_email")).toMatchObject({ successes: 1, failures: 1 });
	});

	it("reports the share of tasks a cached skill served and the authoring time it saved", () => {
		const lib = library();
		const lines = EMAIL("a@b.c", "S", "B");
		lines[lines.length - 1] = `done(skill="send_email")`;
		run(lib, lines, GMAIL, 1500).finish(); // fresh: 6 statements, 9 s to write
		run(lib, [`send_email(to="c@d.e", subject="T", message_body="C")`, "done()"], GMAIL, 400).finish(); // cached: 0.4 s for the call
		run(lib, [`send_email(to="f@g.h", subject="U", message_body="D")`, "done()"], GMAIL, 600).finish(); // cached: 0.6 s
		run(lib, [`step("star", until="Is it starred?", do=lambda: dom.click("button", "Star"))`, "done()"]).finish(); // fresh
		const summary = lib.metrics.summary();
		expect(summary).toMatchObject({ tasks: 4, cached: 2, share: 0.5, measured: 2, savedMsTotal: 9000 - 400 + 9000 - 600, cachedFailed: 0 });
		expect(summary.savedMsMean).toBe((9000 - 400 + 9000 - 600) / 2);
		const lines2 = fs.readFileSync(path.join(dir, "skills", ".metrics.jsonl"), "utf8").trim().split("\n");
		expect(lines2).toHaveLength(4);
		expect(JSON.parse(lines2[1])).toMatchObject({ source: "cached", ok: true, savedMs: 8600, skills: ["send_email"] });
	});
});

describe("modules: questions that fire a skill, and arming", () => {
	const BODY = [`step("scroll", until="Did the page scroll?", do=lambda: keys.press("PageDown"))`];
	const module = (name: string, extra: Partial<ModuleDef> = {}): ModuleDef => ({ name, description: `does ${name}`, params: [], body: BODY, origin: "builtin", createdMs: 1, ...extra });
	const noul: ModuleQuestion = { kind: "noul", instructions: "Is the caller asking for it?" };
	const answer = (top: string, p = 1, value: boolean | string | number = top) => ({ top, p, value });

	it("fires a noul question at its threshold, a score at its level, a choice by its option with that option's arguments", () => {
		expect(fires(noul, answer("true", 0.49))).toBeUndefined();
		expect(fires(noul, answer("true", 0.5))).toEqual({});
		expect(fires({ ...noul, atLeast: 0.9 }, answer("true", 0.8))).toBeUndefined();
		const score: ModuleQuestion = { kind: "score", instructions: "How urgent?", criteria: ["no", "maybe", "yes"] };
		expect(fires(score, answer("maybe", 1, 1.4))).toBeUndefined();
		expect(fires(score, answer("yes", 1, 2))).toEqual({});
		const choice: ModuleQuestion = { kind: "choice", instructions: "Which way?", criteria: { up: "up", down: "down", none: "neither" }, fires: { up: { direction: "up" }, down: { direction: "down" } } };
		expect(fires(choice, answer("down"))).toEqual({ direction: "down" });
		expect(fires(choice, answer("none"))).toBeUndefined();
		expect(fires(choice, answer("toString"))).toBeUndefined();
		expect(questionKey("scroll")).toBe("m_scroll");
	});

	it("hands the executor a program that calls the module, in the call grammar the library reads back", () => {
		const source = callSource("scroll_page", { direction: 'up "a"', pages: 2, fast: true });
		expect(source).toBe('```python\nscroll_page(direction="up \\"a\\"", pages=2, fast=True)\ndone()\n```\n');
		expect(parseSkillCall('scroll_page(direction="up \\"a\\"", pages=2, fast=True)')).toEqual({ name: "scroll_page", args: { direction: 'up "a"', pages: 2, fast: true } });
	});

	it("keeps a module's question and arming in its folder, and refuses a question that cannot fire it", () => {
		const store = new SkillStore(path.join(dir, "skills"));
		const scroll = module("scroll", {
			params: [{ name: "direction", type: "string" }],
			body: [`step("s", until="Did it scroll?", do=lambda: keys.press("{{direction}}"))`],
			question: { kind: "choice", instructions: "Which way is the caller scrolling?", criteria: { PageUp: "up", PageDown: "down", none: "neither" }, fires: { PageUp: { direction: "PageUp" }, PageDown: { direction: "PageDown" } } },
			arm: { always: true },
		});
		expect(store.save(scroll)).toBeUndefined();
		expect(new SkillStore(path.join(dir, "skills")).get("scroll")).toMatchObject({ question: scroll.question, arm: { always: true } });
		expect(parseModuleDef({ ...scroll, question: noul })).toContain("direction needs a default");
		expect(parseModuleDef({ ...scroll, question: { ...scroll.question, fires: { up: {} } } })).toContain("not an option");
		expect(parseModuleDef({ ...scroll, question: { ...scroll.question, fires: { PageUp: {} } } })).toContain("leaves direction unset");
		expect(parseModuleDef({ ...scroll, question: { kind: "choice", instructions: "x?", criteria: { a: "a" }, fires: { a: { direction: "a" } } } })).toContain("two options");
		expect(parseModuleDef({ ...scroll, question: undefined, arm: undefined })).toMatchObject({ name: "scroll" });
		expect(parseModuleDef({ ...module("x"), arm: { always: true } })).toContain("arm needs a question");
	});

	it("arms what the screen, the last programs and the track record make worth asking, and only modules that have a question", () => {
		const lib = library();
		const save = (def: ModuleDef) => expect(lib.store.save(def)).toBeUndefined();
		save(module("scroll", { question: noul, arm: { always: true } }));
		save(module("archive", { app: "mail.google.com", question: noul }));
		save(module("score_goal", { app: "espn.com", question: noul }));
		save(module("again", { question: noul, arm: { after: ["*"] } }));
		save(module("undo_send", { question: noul, arm: { after: ["archive"] } }));
		save(module("plain_skill"));
		const names = (ctx: { url?: string; app?: string }) => lib.armed(ctx).map(item => item.name);
		expect(names({ url: "https://mail.google.com/mail/u/0/#inbox" })).toEqual(["archive", "scroll"]);
		expect(names({ url: "https://www.espn.com/" })).toEqual(["score_goal", "scroll"]);
		expect(names({})).toEqual(["scroll"]);
		// "after" modules arm for AFTER_MS once a program has finished.
		lib.ranLately(["archive"]);
		expect(names({})).toEqual(["scroll", "again", "undo_send"]);
		clock += AFTER_MS + 1;
		expect(names({})).toEqual(["scroll"]);
		// A module that keeps failing is not asked about; a cap keeps the question set small.
		for (let i = 0; i < 3; i++) lib.store.record("scroll", false, clock);
		expect(names({ app: "mail.google.com" })).toEqual(["archive"]);
		expect(lib.armed({ app: "mail.google.com" }, 0)).toEqual([]);
	});

	it("saves what the planner's done(ask=) names as a module its question fires", () => {
		const lib = library();
		run(lib, [`step("arch", until="Is the email archived?", do=lambda: dom.click("button", "Archive"))`, `done(skill="archive_email", about="Archive the open email", ask="Is the caller asking to archive this email?")`]).finish();
		expect(lib.store.get("archive_email")).toMatchObject({ app: "mail.google.com", question: { kind: "noul", instructions: "Is the caller asking to archive this email?" } });
		expect(lib.armed({ url: "https://mail.google.com/mail/u/0/#inbox" }).map(item => item.name)).toEqual(["archive_email"]);
		// Typed text is a param without a default only when a call leaves it out; a recorded one has its defaults, so it fires.
		run(lib, EMAIL("a@b.c", "Hi", "Hello"), GMAIL).finish();
		const send = lib.store.list().find(item => item.name !== "archive_email");
		expect(send?.question).toBeUndefined();
	});

	it("arms and calls built-in modules with the stored ones under one cap; a built-in that is not a module is refused", () => {
		const scroll = module("scroll", { params: [{ name: "dy", type: "number", default: 600 }], body: [`step("s", until="Did it scroll?", do=lambda: pointer.scroll({{dy}}))`], question: noul, arm: { always: true } });
		const lib = new SkillLibrary(new SkillStore(path.join(dir, "skills")), { now: () => clock, builtins: [scroll, module("zoom", { question: noul, arm: { always: true } })] });
		lib.store.save(module("archive", { origin: "hand", question: noul }));
		lib.store.save({ ...scroll, origin: "hand", body: [`step("x", until="Y?", do=lambda: keys.press("a"))`] });
		expect(lib.armed({}).map(item => item.name)).toEqual(["scroll", "zoom", "archive"]);
		expect(lib.armed({}, 2).map(item => item.name)).toEqual(["scroll", "zoom"]);
		expect(lib.expand("scroll", { dy: -300 })).toMatchObject({ statements: [{ src: expect.stringContaining("-300") }] });
		lib.store.record("scroll", true, clock);
		expect(lib.skills().find(item => item.name === "scroll")).toMatchObject({ origin: "builtin", successes: 1 });
		expect(() => new SkillLibrary(new SkillStore(path.join(dir, "skills")), { builtins: [module("Bad Name")] })).toThrow("builtin module Bad Name");
	});
});
