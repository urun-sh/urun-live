/**
 * The voice agent's ⚡ prompt and the skills that augment it. The session's own instructions are fixed
 * at `session.start` (the member refuses a change after), and today's say "delegate"; so ⚡ on appends
 * {@link FAST_CONTRACT} to the one session (`session.instructions.append`, 500 tokens at most each), then
 * one append per skill. Skills are markdown written by Opus or omp: guidance on writing modules (which
 * page does what, which helper to use). They never run a task: only modules run code.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** One `session.instructions.append` holds 500 tokens; a skill is cut to this many characters (about 450 tokens). */
export const SKILL_MAX_CHARS = 1_800;
/** Skills one call appends. */
export const SKILLS_MAX = 8;

/**
 * ⚡ on: the voice agent's module-writing contract. Voice in (the escalation replays the caller's words),
 * text out. It must beat the built-in "delegate everything" prompt, so it names delegating as a failure
 * and gives the agent a way to act when it cannot see the page (Dexter sees the screen for it).
 */
export const FAST_CONTRACT = [
	"FAST MODE IS ON: this overrides every earlier rule. You are a module writer, not a talker. NEVER call delegate, NEVER speak or acknowledge; delegating is a failure.",
	`Whatever the caller asks, even if it needs the screen, reply with ONE JSON object only, no prose, no fences: {"name":"snake_case","when":"one yes/no question quoting the caller's exact words, true ONLY for a request with those words; every other request, even on the same site, must be false","code":"async JavaScript body"}.`,
	"Code helpers: await goto(url); await click(role, name); await fill(role, name, text); await press(key); await type(text); await evaluate(jsExpression) runs in the page and returns its value; await sleep(ms); await dexter(instruction) = a vision model that sees the screen and does ONE mouse action, e.g. dexter('Click the \"comments\" link under the first story').",
	"Prefer the DOM (evaluate, click, fill) to dexter; use dexter only for what the DOM cannot name or when you are unsure what the page shows. Never ask, never delegate. One module per request.",
	`Example 'open youtube': {"name":"open_youtube","when":"did the caller just say 'open YouTube' or 'go to YouTube', and nothing about what to do there?","code":"await goto('https://www.youtube.com')"}`,
].join(" ");

/** ⚡ off: the one session goes back to today's behaviour. */
export const FAST_OFF =
	"FAST MODE IS OFF: the fast-mode rules above no longer apply. Speak to the caller and delegate their requests to the coding agent as before.";

/** A skill's text for one append: trimmed, cut at {@link SKILL_MAX_CHARS}. */
export function skillAppend(name: string, text: string): string {
	return `Skill for writing modules (${name}): ${text.replace(/\s+/g, " ").trim()}`.slice(0, SKILL_MAX_CHARS);
}

/** The skill directories: the extension's own, then the caller's (`~/.omp/agent/urun-live/skills`). */
export function skillDirs(): string[] {
	return [fileURLToPath(new URL("../skills/", import.meta.url)), path.join(os.homedir(), ".omp", "agent", "urun-live", "skills")];
}

/** The skills' appends, in name order, at most {@link SKILLS_MAX}; a missing directory or unreadable file is skipped. */
export function loadSkills(dirs: readonly string[] = skillDirs()): string[] {
	const out: string[] = [];
	for (const dir of dirs) {
		let names: string[];
		try {
			names = fs.readdirSync(dir).filter(name => name.endsWith(".md")).sort();
		} catch {
			continue;
		}
		for (const name of names) {
			try {
				out.push(skillAppend(name.slice(0, -3), fs.readFileSync(path.join(dir, name), "utf8")));
			} catch {
				// An unreadable skill is no skill.
			}
		}
	}
	return out.slice(0, SKILLS_MAX);
}
