/**
 * The agent's home, one folder the omp plugin and the local call page share, under the agent dir
 * (`$URUN_LIVE_HOME`, else `<agent dir>/urun-live/home`):
 *
 *   SOUL.md            who the agent is; seeded once, then the user's
 *   MEMORY.md          one fact per line, the first 200 loaded each session; seeded once
 *   memory/<topic>.md  details, read on demand, never loaded
 *   skills/<name>/     SKILL.md each, listed by omp as skills
 *   AGENTS.md          what this folder is; rewritten when it differs
 *   chat.json          the Home Chat: the session file a call resumes
 *   .forgotten.jsonl   one tombstone per forgotten fact (record.ts)
 *
 * Seeding follows urun-sh/orca da73acc src/main/bots/bot-home.ts:150-226 (MIT, Copyright (c) 2026 Lovecast Inc.).
 */
import { randomBytes } from "node:crypto";
import { type Dirent, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agentDir } from "../config";
import { BOT_MEMORY_SEED_INTRO } from "./memory-lines";

export const MEMORY_SEED = `# Memory\n\n${BOT_MEMORY_SEED_INTRO}\n`;
export const SOUL_SEED = "# Soul\n\nDescribe your agent here: what it is for, how it talks, and what it must never do.\n";
const AGENTS_MD = [
	"# Home",
	"",
	"This folder is the uRun Live agent's home. Every omp session with urun-live loads SOUL.md and the first 200 lines of MEMORY.md.",
	"",
	"- SOUL.md says who the agent is and how it works. Change it only when the user asks.",
	"- MEMORY.md is its memory: one line per fact, details in memory/<topic>.md.",
	'- Remove or replace a line with the memory_forget tool (or `/urun-live home forget <its words>`); a line taken out any other way is put back.',
	"- Skills go in skills/<name>/SKILL.md.",
	"",
	"urun-live writes this file, chat.json and .forgotten.jsonl; edits to them are replaced.",
	"",
].join("\n");

/** `$URUN_LIVE_HOME`, else `<agent dir>/urun-live/home`. */
export function homeDir(hostAgentDir?: string): string {
	return process.env.URUN_LIVE_HOME?.trim() || path.join(agentDir(hostAgentDir), "urun-live", "home");
}

// MEMORY.md's reads and writes are synchronous: a print-mode omp (`-p`) exits once it has emitted
// agent_end, without waiting for a handler's file I/O, so a turn end must finish in one go.

/** The file's text; null when it is missing. */
export function readText(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Writes the whole file through a temp file and a rename, so a reader never sees half of it. */
function writeAtomic(file: string, text: string): string {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(temp, text);
	return temp;
}

/** Replaces the file's text with `next` only while it still reads `expected`; false when another write
 *  got there first. The compare runs again just before the rename, which narrows the race to that step. */
export function replaceText(file: string, expected: string, next: string): boolean {
	if (readText(file) !== expected) return false;
	const temp = writeAtomic(file, next);
	if (readText(file) !== expected) {
		rmSync(temp, { force: true });
		return false;
	}
	renameSync(temp, file);
	return true;
}

/** Creates the file only while it is missing; false when it exists. */
export function writeNew(file: string, text: string): boolean {
	try {
		writeFileSync(file, text, { flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

/** Safe to repeat: SOUL.md and MEMORY.md are written only while missing, AGENTS.md only when it differs. */
export async function seedHome(dir: string): Promise<void> {
	await fs.mkdir(path.join(dir, "memory"), { recursive: true });
	await fs.mkdir(path.join(dir, "skills"), { recursive: true });
	writeNew(path.join(dir, "SOUL.md"), SOUL_SEED);
	writeNew(path.join(dir, "MEMORY.md"), MEMORY_SEED);
	const agents = path.join(dir, "AGENTS.md");
	if (readText(agents) !== AGENTS_MD) await fs.writeFile(agents, AGENTS_MD);
}

/** The Home Chat: the session file a call resumes, kept in `<home>/chat.json`. */
export interface ChatPointer {
	/** The session file, or null when there is none or it is gone. */
	get(): Promise<string | null>;
	set(sessionFile: string): Promise<void>;
	/** Start fresh: the next session with a turn becomes the Home Chat. */
	reset(): Promise<void>;
}

export function chatPointer(dir: string): ChatPointer {
	const file = path.join(dir, "chat.json");
	return {
		async get() {
			let pointer: unknown;
			try {
				pointer = JSON.parse(readText(file) ?? "null");
			} catch {
				return null;
			}
			const sessionFile = typeof pointer === "object" && pointer !== null && "sessionFile" in pointer ? pointer.sessionFile : undefined;
			if (typeof sessionFile !== "string") return null;
			try {
				await fs.access(sessionFile);
				return sessionFile;
			} catch {
				return null;
			}
		},
		async set(sessionFile) {
			const text = `${JSON.stringify({ sessionFile })}\n`;
			if (readText(file) !== text) renameSync(writeAtomic(file, text), file);
		},
		async reset() {
			await fs.rm(file, { force: true });
		},
	};
}

/**
 * Links each `<home>/skills/<name>` that has a SKILL.md into `target` (omp's user skills folder,
 * `<agent dir>/skills`), so omp lists it: omp 19.1.1 declares `resources_discover` but never emits it.
 * Never replaces or removes an entry it did not make: a name the user already has stays theirs.
 */
export async function linkSkills(skillsDir: string, target: string): Promise<{ linked: string[]; clashes: string[] }> {
	const linked: string[] = [];
	const clashes: string[] = [];
	let entries: Dirent[];
	try {
		entries = await fs.readdir(skillsDir, { withFileTypes: true });
	} catch {
		return { linked, clashes };
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const source = path.join(skillsDir, entry.name);
		if (readText(path.join(source, "SKILL.md")) === null) continue;
		const link = path.join(target, entry.name);
		const existing = await fs.readlink(link).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : ""));
		if (existing === source) continue;
		if (existing !== null) {
			clashes.push(entry.name);
			continue;
		}
		await fs.mkdir(target, { recursive: true });
		await fs.symlink(source, link, "dir");
		linked.push(entry.name);
	}
	return { linked, clashes };
}
