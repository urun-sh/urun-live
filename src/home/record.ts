/**
 * MEMORY.md as this process last recorded it. A turn end puts back what a write lost against it; a
 * change through here (forget, or a fact the call page adds) is the one way a fact leaves it. Every
 * change runs as one step on the record's queue.
 *
 * Two writers on one home (two omp processes, or a plugin and the call page in another) would put
 * back each other's forgets, so a forget also appends a tombstone `{key, at}` to
 * `<home>/.forgotten.jsonl`, and a turn end leaves out a lost fact tombstoned at or after the read
 * its record came from.
 *
 * Trimmed from urun-sh/orca da73acc src/main/bots/bot-memory-record.ts:45-175,223-257 (MIT,
 * Copyright (c) 2026 Lovecast Inc.): one home instead of a map of bots, tombstones added, history,
 * undo and the re-add guard left out.
 */
import { appendFileSync } from "node:fs";
import * as path from "node:path";
import { readText, replaceText, writeNew } from "./home";
import {
	addBotMemoryFact,
	applyBotMemoryChange,
	type BotMemoryChange,
	botMemoryChange,
	botMemoryDate,
	botMemoryLineKey,
	dropBotMemoryFact,
	mergeBotMemoryChanges,
	tagBotMemoryChanges,
} from "./memory-lines";

const REWRITE_ATTEMPTS = 3;
const NO_CHANGE: BotMemoryChange = { added: [], removed: [] };
export const TOMBSTONES = ".forgotten.jsonl";

export class MemoryRecord {
	readonly #file: string;
	readonly #tombstones: string;
	/** Null: not known yet, so a turn end takes everything in the file as new. */
	#text: string | null = null;
	/** When the read the record came from started (ms): tombstones from then on win over put-back. */
	#readAt = 0;
	#settled: Promise<unknown> = Promise.resolve();

	constructor(readonly dir: string) {
		this.#file = path.join(dir, "MEMORY.md");
		this.#tombstones = path.join(dir, TOMBSTONES);
	}

	get text(): string | null {
		return this.#text;
	}

	/** What a session start read (at `readAt`), while the record is not known yet. */
	started(text: string | null, readAt: number): void {
		if (this.#text !== null) return;
		this.#text = text;
		this.#readAt = readAt;
	}

	/** Runs `step` after the earlier steps; what it returns (with the time its read started) is
	 *  recorded, undefined keeps the record. Rejects with the step's error, recording nothing. */
	async #after(step: (text: string | null) => Promise<{ text: string; readAt: number } | undefined>): Promise<void> {
		const run = this.#settled.then(async () => {
			const next = await step(this.#text);
			if (next) {
				this.#text = next.text;
				this.#readAt = next.readAt;
			}
		});
		this.#settled = run.catch(() => {});
		await run;
	}

	/** Makes the change `make` asks for on MEMORY.md as it is now and on the record, as one step;
	 *  what the file and the record took. Throws when every guarded write lost: MEMORY.md is then unchanged. */
	async change(make: (file: string, record: string | null) => BotMemoryChange): Promise<BotMemoryChange> {
		let made = NO_CHANGE;
		await this.#after(async text => {
			for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt += 1) {
				const readAt = Date.now();
				const current = readText(this.#file);
				const base = current ?? "";
				const asked = make(base, text);
				const next = applyBotMemoryChange(base, asked);
				const recorded = text === null ? next : applyBotMemoryChange(text, asked);
				const wrote = current === null ? writeNew(this.#file, next) : next === current || replaceText(this.#file, current, next);
				if (wrote) {
					made = mergeBotMemoryChanges(botMemoryChange(base, next), text === null ? NO_CHANGE : botMemoryChange(text, recorded));
					return { text: recorded, readAt };
				}
			}
			throw new Error("MEMORY.md kept changing; try again.");
		});
		return made;
	}

	/** Takes `fact` (its words, or its whole line) out of MEMORY.md and the record, and tombstones it;
	 *  false when neither had it. */
	async forget(fact: string): Promise<boolean> {
		const made = await this.change((file, record) => ({
			added: [],
			removed: [file, record ?? ""].flatMap(text => botMemoryChange(text, dropBotMemoryFact(text, fact).text).removed),
		}));
		const keys = [...new Set(made.removed.map(botMemoryLineKey).filter(key => key !== null))];
		// After the write: a reader that read before it still holds the fact, and its read is older than this.
		const at = Date.now();
		if (keys.length) appendFileSync(this.#tombstones, keys.map(key => `${JSON.stringify({ key, at })}\n`).join(""));
		return made.removed.length > 0;
	}

	/** A dated fact on top, as the user adds one (the call page, `/urun-live home remember`). */
	async addFact(text: string, now = new Date()): Promise<BotMemoryChange> {
		return this.change(file => botMemoryChange(file, addBotMemoryFact(file, text, botMemoryDate(now))));
	}

	/** A turn end: puts back the facts a write lost since the record (unless forgotten since), and marks
	 *  the new ones with `label` (null: the user's own). What it put back; nothing when it could not
	 *  read the file or every try lost to another write, so the next turn end tries again. */
	async turnEnded(label: string | null): Promise<{ putBack: string[] }> {
		let putBack: string[] = [];
		await this.#after(async text => {
			const before = text ?? "";
			for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt += 1) {
				const readAt = Date.now();
				const current = readText(this.#file);
				if (current === null) return undefined;
				const forgotten = this.#forgottenSince(this.#readAt);
				const lost = botMemoryChange(before, current).removed.filter(line => !forgotten.has(botMemoryLineKey(line) ?? ""));
				const restored = applyBotMemoryChange(current, { added: lost, removed: [] });
				const added = botMemoryChange(before, restored).added.length > 0;
				// Before the record knew the file, every line reads as new: nothing is marked then.
				const tagged = tagBotMemoryChanges(before, restored, added && text !== null ? label : null);
				if (tagged === current || replaceText(this.#file, current, tagged)) {
					putBack = botMemoryChange(current, restored).added.map(({ line }) => line);
					return { text: tagged, readAt };
				}
			}
			return undefined;
		});
		return { putBack };
	}

	/** Fact keys tombstoned at or after `since`. */
	#forgottenSince(since: number): Set<string> {
		const keys = new Set<string>();
		for (const line of (readText(this.#tombstones) ?? "").split("\n")) {
			try {
				const entry: unknown = JSON.parse(line);
				if (typeof entry !== "object" || entry === null || !("key" in entry) || !("at" in entry)) continue;
				if (typeof entry.key === "string" && typeof entry.at === "number" && entry.at >= since) keys.add(entry.key);
			} catch {
				// A torn or blank line.
			}
		}
		return keys;
	}
}
