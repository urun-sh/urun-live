/**
 * ⚡ Fast mode asks the local omp agent to write a skill when the planner cannot. Three things send it:
 * the planner calls `learn(task="...")` (it cannot do the task with its actions, or no saved skill fits),
 * the same step fails twice, or a saved skill's own step fails twice. The {@link Escalator} decides when;
 * the controller sends {@link skillRequestPrompt} to omp as a user message, omp writes a skill folder in
 * the skills directory and tests it with the `urun_live_skill` tool, and when omp ends its turn the
 * controller wakes the planner with {@link skillReadyMessage}.
 */
import { PLANNER_INSTRUCTIONS } from "./program";
import type { SkillContext } from "./skills";

/** What the voice side says when the planner calls `learn`. */
export const LEARNING_SAY = "I'll learn how to do that.";

/** How long one request may hold the local agent before another can start. */
export const ESCALATION_BUSY_MS = 5 * 60_000;
/** Two failures of one step this far apart or closer ask for a skill. */
export const FAILURE_WINDOW_MS = 10 * 60_000;

export interface EscalationRequest {
	/** `cannot`: the planner said so. `failed`: a step failed twice. */
	kind: "cannot" | "failed";
	/** What the caller wants, in the planner's words (`cannot`), or the step that keeps failing (`failed`). */
	task: string;
	/** The planner's program so far, one statement per entry. */
	program: string[];
	/** The failing step and why, for `failed`. */
	step?: string;
	why?: string;
	/** The saved skill the failing step belongs to, which omp should repair. */
	skill?: string;
	ctx: SkillContext;
}

/** Decides when the local agent is asked, and asks it once at a time. */
export class Escalator {
	#fails = new Map<string, { count: number; atMs: number }>();
	#active: { request: EscalationRequest; sinceMs: number } | undefined;

	constructor(private readonly now: () => number) {}

	/** The request being worked on, if the local agent has not finished it. */
	get active(): EscalationRequest | undefined {
		if (this.#active && this.now() - this.#active.sinceMs > ESCALATION_BUSY_MS) this.#active = undefined;
		return this.#active?.request;
	}

	/** The planner said it cannot. The request to send, or undefined while one is already out. */
	cannot(task: string, program: string[], ctx: SkillContext): EscalationRequest | undefined {
		return this.#open({ kind: "cannot", task, program, ctx });
	}

	/** A step failed. The second failure of the same step within {@link FAILURE_WINDOW_MS} is the request to send. */
	failed(step: string, why: string, program: string[], ctx: SkillContext, skill?: string): EscalationRequest | undefined {
		const key = `${ctx.app ?? ctx.url ?? ""}|${skill ?? ""}|${step}`;
		const nowMs = this.now();
		const before = this.#fails.get(key);
		const count = before && nowMs - before.atMs <= FAILURE_WINDOW_MS ? before.count + 1 : 1;
		this.#fails.set(key, { count, atMs: nowMs });
		if (count < 2) return undefined;
		this.#fails.delete(key);
		return this.#open({ kind: "failed", task: `the step "${step}" keeps failing`, program, step, why, ...(skill ? { skill } : {}), ctx });
	}

	/** The local agent finished (or gave up): the next request may go. */
	finish(): void {
		this.#active = undefined;
	}

	#open(request: EscalationRequest): EscalationRequest | undefined {
		if (this.active) return undefined;
		this.#active = { request, sinceMs: this.now() };
		return request;
	}
}

/** The message that asks omp to write the skill. `dir` is the skills folder; `skills` the saved skills' signatures. */
export function skillRequestPrompt(request: EscalationRequest, dir: string, skills: string[]): string {
	const where = request.ctx.url ?? request.ctx.app ?? "unknown";
	return `<skill-request>
The voice agent's fast planner could not finish a task on the caller's shared screen. Write a reusable skill for it, test it, and stop. Do not do the task by hand: the skill's own run is the task.

Why you were asked: ${request.kind === "cannot" ? `the planner said it cannot: ${request.task}` : `${request.task}${request.skill ? ` (a step of the saved skill ${request.skill})` : ""}; it said: ${request.why ?? "no reason given"}`}
On screen: ${where}
${request.program.length ? `The planner's program so far:\n${request.program.join("\n")}\n` : ""}${request.skill ? `Repair ${request.skill}: rewrite its folder, keeping its name.\n` : ""}
A skill is a folder ${dir}/<name with - for _>/ with three files (the name is lower_snake_case):
- SKILL.md: frontmatter \`name:\` (the folder's name) and \`description:\` (one line, said as what it does), then a line on when to use it.
- program.py: the program, one top-level call per statement (blank lines and # comment lines are fine). \`{{param}}\` stands for a param's value, inside a string or bare. No done() and no cancel().
- params.json: {"name": "lower_snake_case", "params": [{"name": "to", "type": "string"|"number"|"boolean", "default": "optional, but a param without one must be passed by the caller"}], "app": "host or app name it applies to, when it does", "url": "URL prefix, optional", "origin": "omp", "createdMs": ${Date.now()}}. Add "question": {"kind": "noul", "instructions": "Is the caller asking to ...?"} and "arm": {"always": true} only for a task needing no new values, which then runs when Sense hears the caller ask for it.
A skill may call other saved skills as name(key=value).${skills.length ? `\nSaved skills:\n${skills.map(item => `- ${item}`).join("\n")}` : ""}

The program language the planner writes in:
${PLANNER_INSTRUCTIONS}

Use the urun_live_skill tool: action "check" and the skill's name reports what is wrong with the folder; action "try" runs the skill on the caller's screen with args (an object of the call's keyword arguments) and says whether it worked. Fix and try again until it works, at most 3 tries. Then end with one short sentence, written to be spoken: the skill's name, or why you could not.
</skill-request>`;
}

/** What the planner is told once the local agent has finished. `written`: signatures of the skills it wrote or repaired. `ran`: a try already ran it on the screen. */
export function skillReadyMessage(written: string[], ran: boolean, said: string): string {
	if (written.length === 0) return `[fast loop] the local agent could not write a skill: ${said || "it gave no reason"}. Tell the caller in one short answer(...) line.`;
	return `[fast loop] the local agent wrote: ${written.join("; ")}.${ran ? " It already ran once and worked, so the task is done: say so in one short answer(...) line." : " Call it to continue the task."}`;
}
