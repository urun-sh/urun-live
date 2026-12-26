/** The mic gate without headphones: the session streams silence all call long, so only speech may close it. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Speaker } from "../src/audio";
import { SAMPLE_RATE } from "../src/protocol";

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "urun-player-"));
const savedPath = process.env.PATH;

beforeAll(() => {
	fs.writeFileSync(path.join(bin, "play"), "#!/bin/sh\nexec /bin/cat >/dev/null\n", { mode: 0o755 });
	process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
});

afterAll(() => {
	process.env.PATH = savedPath;
	fs.rmSync(bin, { recursive: true, force: true });
});

/** 100 ms of PCM16 at one level. */
function chunk(level: number): Uint8Array {
	return new Uint8Array(new Int16Array(SAMPLE_RATE / 10).fill(level).buffer);
}

test("the session's silence leaves the mic open; the agent's speech closes it", () => {
	const speaker = new Speaker();
	const fail = (error: Error): void => {
		throw error;
	};
	try {
		for (let i = 0; i < 20; i++) speaker.write(chunk(1), fail);
		expect(speaker.active).toBe(false);
		speaker.write(chunk(4000), fail);
		expect(speaker.active).toBe(true);
	} finally {
		speaker.stop();
	}
	expect(speaker.active).toBe(false);
});
