import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { checkApiKey, cleanApiKey, hasApiKey } from "../src/credentials.ts";

const envWithHome = () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-key-"));
	return { env: { PI_CODING_AGENT_DIR: path.join(home, "agent") } as NodeJS.ProcessEnv, home };
};

const writeKeyFile = (env: NodeJS.ProcessEnv, contents: object) => {
	const file = path.join(env.PI_CODING_AGENT_DIR as string, "urun-live.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
};

test("a fresh Mac has no key; one in the environment or in the extension's key file counts", () => {
	const { env } = envWithHome();
	assert.equal(hasApiKey(env), false);
	assert.equal(hasApiKey({ ...env, URUN_API_KEY: " urun_sk_x " }), true);
	writeKeyFile(env, { baseUrl: "https://example.test" });
	assert.equal(hasApiKey(env), false);
	writeKeyFile(env, { apiKey: "urun_sk_file" });
	assert.equal(hasApiKey(env), true);
});

test("an unreadable key file means no key, not a crash", () => {
	const { env } = envWithHome();
	writeKeyFile(env, "{nope");
	assert.equal(hasApiKey(env), false);
});

test("a pasted key is trimmed, and empty or spaced text is refused", () => {
	assert.equal(cleanApiKey("  urun_sk_abc\n"), "urun_sk_abc");
	assert.equal(cleanApiKey("   "), undefined);
	assert.equal(cleanApiKey("urun sk"), undefined);
});

const keyServer = async (handler: (authorization: string | undefined) => number) => {
	const http = await import("node:http");
	const seen: (string | undefined)[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request.url);
		response.statusCode = handler(request.headers.authorization);
		response.end("{}");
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
