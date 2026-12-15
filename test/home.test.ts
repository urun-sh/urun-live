// bun test test/home.test.ts: forget, put-back and the tombstone across two records on one home,
// the way two omp processes (or omp and the call page in another) share it.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { seedHome } from "../src/home/home";
import { MemoryRecord, TOMBSTONES } from "../src/home/record";

let dir: string;
const memoryFile = () => path.join(dir, "MEMORY.md");
const memory = () => fs.readFile(memoryFile(), "utf8");

/** A record as a session start makes it: the file as it reads now. */
async function started(): Promise<MemoryRecord> {
	const record = new MemoryRecord(dir);
	const readAt = Date.now();
	record.started(await memory(), readAt);
	return record;
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "urun-live-home-"));
	await seedHome(dir);
	await fs.appendFile(memoryFile(), "\n- 2026-12-01 The user deploys on Fridays\n- 2026-12-02 Staging is eu-west-1\n");
});

afterEach(async () => {
	setSystemTime();
	await fs.rm(dir, { recursive: true, force: true });
});

describe("home memory record", () => {
	it("puts back a line taken out without a forget", async () => {
		const a = await started();
		await fs.writeFile(memoryFile(), (await memory()).replace("- 2026-12-02 Staging is eu-west-1\n", ""));
		const { putBack } = await a.turnEnded(null);
		expect(putBack).toEqual(["- 2026-12-02 Staging is eu-west-1"]);
		expect(await memory()).toContain("Staging is eu-west-1");
	});

	it("keeps a forget from one record when another, read before it, ends a turn", async () => {
		const a = await started();
		const b = await started();
		expect(await b.forget("Staging is eu-west-1")).toBe(true);
		expect(await memory()).not.toContain("Staging is eu-west-1");
		const tombstones = await fs.readFile(path.join(dir, TOMBSTONES), "utf8");
		expect(tombstones).toContain('"key":"Staging is eu-west-1"');

		// A still recorded the fact; without the tombstone its turn end would put it back.
		expect((await a.turnEnded(null)).putBack).toEqual([]);
		expect(await memory()).not.toContain("Staging is eu-west-1");

		// A fresh record (a restart) starts from the file without it.
		const c = await started();
		expect((await c.turnEnded(null)).putBack).toEqual([]);
		expect(await memory()).not.toContain("Staging is eu-west-1");
		expect(await memory()).toContain("The user deploys on Fridays");
	});

	it("puts back a fact re-added after its forget, then taken out without one", async () => {
		const a = await started();
		await a.forget("Staging is eu-west-1");
		// The re-add reads after the tombstone: a tombstone counts only against reads older than itself.
		setSystemTime(new Date(Date.now() + 1000));
		await fs.appendFile(memoryFile(), "- 2026-12-03 Staging is eu-west-1\n");
		await a.turnEnded(null);
		await fs.writeFile(memoryFile(), (await memory()).replace("- 2026-12-03 Staging is eu-west-1\n", ""));
		expect((await a.turnEnded(null)).putBack).toEqual(["- 2026-12-03 Staging is eu-west-1"]);
	});

	it("marks a fact a turn adds with where it came from", async () => {
		const a = await started();
		await fs.appendFile(memoryFile(), "- 2026-12-04 The caller prefers short answers\n");
		await a.turnEnded("uRun Live call");
		expect(await memory()).toContain("- 2026-12-04 The caller prefers short answers · from: uRun Live call");
		expect(await memory()).toContain("- 2026-12-01 The user deploys on Fridays\n");
	});
});
