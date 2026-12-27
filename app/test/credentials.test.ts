import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { checkApiKey, chooseModel, cleanApiKey, copiedApiKey, findApiKey } from "../src/credentials.ts";

test("only a whole uRun key is taken from what the caller copied", () => {
	const key = `urun_sk_${"aB3-_".repeat(8)}`;
	assert.equal(copiedApiKey(` ${key}\n`), key);
	for (const other of ["", "hunter2", "urun_sk_", `my key is ${key}`, `${key} ${key}`]) assert.equal(copiedApiKey(other), undefined);
});

const envWithHome = () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-key-"));
	return { env: { PI_CODING_AGENT_DIR: path.join(home, "agent") } as NodeJS.ProcessEnv, home };
};

const writeKeyFile = (env: NodeJS.ProcessEnv, contents: object) => {
	const file = path.join(env.PI_CODING_AGENT_DIR as string, "urun-live.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
};

test("a fresh Mac has no key; one in the environment or in the extension's key file is found", () => {
	const { env } = envWithHome();
	assert.equal(findApiKey(env), undefined);
	assert.equal(findApiKey({ ...env, URUN_API_KEY: " urun_sk_x " }), "urun_sk_x");
	writeKeyFile(env, { baseUrl: "https://example.test" });
	assert.equal(findApiKey(env), undefined);
	writeKeyFile(env, { apiKey: "urun_sk_file" });
	assert.equal(findApiKey(env), "urun_sk_file");
	assert.equal(findApiKey({ ...env, URUN_API_KEY: "urun_sk_env" }), "urun_sk_env");
});

test("an unreadable key file means no key, not a crash", () => {
	const { env } = envWithHome();
	writeKeyFile(env, "{nope");
	assert.equal(findApiKey(env), undefined);
});

test("a pasted key is trimmed, and empty or spaced text is refused", () => {
	assert.equal(cleanApiKey("  urun_sk_abc\n"), "urun_sk_abc");
	assert.equal(cleanApiKey("   "), undefined);
	assert.equal(cleanApiKey("urun sk"), undefined);
});

const keyServer = async (handler: (authorization: string | undefined) => number, body = "{}") => {
	const http = await import("node:http");
	const seen: (string | undefined)[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request.url);
		response.statusCode = handler(request.headers.authorization);
		response.end(body);
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { env: { ...envWithHome().env, URUN_BASE_URL: `http://127.0.0.1:${port}` } as NodeJS.ProcessEnv, seen, close: () => server.close() };
};

test("a key is checked with one call to uRun: 401 and 403 are refusals, anything else passes", async () => {
	const server = await keyServer(authorization => (authorization === "Bearer good" ? 200 : authorization === "Bearer forbidden" ? 403 : 401));
	try {
		assert.equal(await checkApiKey(server.env, "good"), "ok");
		assert.equal(await checkApiKey(server.env, "bad"), "rejected");
		assert.equal(await checkApiKey(server.env, "forbidden"), "rejected");
		assert.deepEqual(server.seen, ["/v1/models", "/v1/models", "/v1/models"]);
	} finally {
		server.close();
	}
});

test("no answer from uRun is not a verdict on the key", async () => {
	const server = await keyServer(() => 200);
	const env = { ...server.env };
	server.close();
	assert.equal(await checkApiKey(env, "good", 1000), "unreachable");
});

test("the agent runs on the first text model the key's listing offers; none when uRun does not answer", async () => {
	const server = await keyServer(() => 200, JSON.stringify({ data: [{ id: "sense-latest:bf16", context_length: 16384 }, { id: "qwen3.8-27b:nvfp4", context_length: 262144, ready: true }] }));
	try {
		assert.equal(await chooseModel(server.env, "urun_sk_x"), "urun/qwen3.8-27b:nvfp4");
		assert.equal(await chooseModel({ ...server.env, URUN_LIVE_MODEL: "urun/other" }, "urun_sk_x"), "urun/other");
	} finally {
		server.close();
	}
	const refusing = await keyServer(() => 401);
	try {
		assert.equal(await chooseModel(refusing.env, "bad"), undefined);
	} finally {
		refusing.close();
	}
});

test("the Mac app's key check and model choice say its name and version; anything else adds no header", async () => {
	const http = await import("node:http");
	const seen: unknown[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request.headers["x-urun-client"]);
		response.end("{}");
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const env: NodeJS.ProcessEnv = { ...envWithHome().env, URUN_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
	try {
		for (const client of ["urun-live-mac/9.9.9", undefined]) {
			env.URUN_LIVE_CLIENT = client;
			await checkApiKey(env, "k");
			await chooseModel(env, "k");
		}
		assert.deepEqual(seen, ["urun-live-mac/9.9.9", "urun-live-mac/9.9.9", undefined, undefined]);
	} finally {
		server.close();
	}
});
