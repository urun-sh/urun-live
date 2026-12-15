import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { startOmp } from "../src/omp.ts";

// Run by node itself: Windows cannot spawn a script directly (EFTYPE).
const fakeOmp = path.join(import.meta.dirname, "fixtures", "fake-omp.mjs");
const options = (env: NodeJS.ProcessEnv = {}) => ({
	omp: process.execPath,
	ompArgs: [fakeOmp],
	extension: "unused",
	cwd: os.tmpdir(),
	env: { ...process.env, ...env },
});

test("the page's link is the one omp writes to the file the app names", async () => {
	const server = startOmp(options());
	try {
		assert.equal(await server.page, "http://127.0.0.1:4321/call#t=abc");
	} finally {
		server.stop();
	}
});

test("when omp cannot serve the page, its dialogs are cancelled and its warning is the error", async () => {
	const server = startOmp(options({ FAKE_OMP_NO_KEY: "1" }));
	await assert.rejects(server.page, /exited \(code 0\)[\s\S]*No uRun API key/);
	server.stop();
});
