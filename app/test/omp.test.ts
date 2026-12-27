import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { chooseOmp, loginShellEnv, StartError, startOmp } from "../src/omp.ts";

// Run by node itself: Windows cannot spawn a script directly (EFTYPE).
const fakeOmp = path.join(import.meta.dirname, "fixtures", "fake-omp.mjs");
const options = (env: NodeJS.ProcessEnv = {}) => ({
	omp: process.execPath,
	ompArgs: [fakeOmp],
	extensions: ["unused"],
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

test("when omp finishes /urun-live page without a page, the app says why at once, not at the timeout", async () => {
	const started = Date.now();
	const server = startOmp(options({ FAKE_OMP_NO_KEY: "1" }));
	try {
		await assert.rejects(server.page, (error: Error) => /without serving the call page[\s\S]*No uRun API key/.test(error.message) && !/mnemopi|memory backend/i.test(error.message));
		assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
	} finally {
		server.stop();
	}
});

test("an omp that never answers is given up on after the timeout", async () => {
	const server = startOmp({ ...options({ FAKE_OMP_SILENT: "1" }), timeoutMs: 1000 });
	try {
		await assert.rejects(server.page, /did not serve the call page within 1 s/);
	} finally {
		server.stop();
	}
});

test("the bundled omp is used unless one is configured, and a configured one must exist", () => {
	assert.deepEqual(chooseOmp(undefined, process.execPath), { path: process.execPath, bundled: true });
	assert.throws(() => chooseOmp(undefined, "/nonexistent/omp"), /no omp of its own/);
	assert.throws(() => chooseOmp("/nonexistent/omp", process.execPath), /you configured \(\/nonexistent\/omp\) is not an executable/);
});

const shells = process.platform === "win32" ? { skip: "no login shell on Windows" } : {};

function fakeShell(body: string): string {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-shell-")), "shell");
	fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
}

test("the login shell's environment includes what its startup files export", shells, async () => {
	// Called as `<shell> -ilc <script>`: $2 is the script.
	const shell = fakeShell('export URUN_LIVE_FROM_RC=yes\nexec /bin/sh -c "$2"');
	const env = await loginShellEnv({ ...process.env, SHELL: shell });
	assert.equal(env?.URUN_LIVE_FROM_RC, "yes");
	assert.equal(env?.ELECTRON_RUN_AS_NODE, undefined);
});

test("a login shell that ignores SIGTERM and never finishes is killed at the timeout", shells, async () => {
	const shell = fakeShell("trap '' TERM\nsleep 60");
	const started = Date.now();
	assert.equal(await loginShellEnv({ ...process.env, SHELL: shell }, 300), undefined);
	assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("what the caller reads about a failed start never mentions omp", async () => {
	const summaries: string[] = [];
	const failed = async (server: ReturnType<typeof startOmp>) => {
		try {
			await assert.rejects(server.page, (error: unknown) => error instanceof StartError && (summaries.push(error.summary), true));
		} finally {
			server.stop();
		}
	};
	await failed(startOmp(options({ FAKE_OMP_NO_KEY: "1" })));
	await failed(startOmp({ ...options({ FAKE_OMP_SILENT: "1" }), timeoutMs: 500 }));
	await failed(startOmp({ ...options(), omp: "/nonexistent/omp", ompArgs: [] }));
	for (const run of [() => chooseOmp(undefined, "/nonexistent/omp"), () => chooseOmp("/nonexistent/omp", process.execPath)]) {
		assert.throws(run, (error: unknown) => error instanceof StartError && (summaries.push(error.summary), true));
	}
	assert.equal(summaries.length, 5);
	for (const summary of summaries) assert.doesNotMatch(summary, /\bomp\b/i);
});
