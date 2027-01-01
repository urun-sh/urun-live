import * as assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";

import register, { chatModels } from "../urun-models/index.ts";

const listing = {
	data: [
		{ id: "deepseek-v4.1-flash:fp4", context_length: 1048576, capabilities: { reasoning: true }, ready: false },
		{ id: "parakeet-tdt-0.6b-v3:bf16", context_length: null, capabilities: { reasoning: false }, ready: false },
		{ id: "qwen3.8-27b:nvfp4", context_length: 262144, capabilities: { reasoning: true }, ready: true },
		{ id: "sense-latest:bf16", context_length: 16384, capabilities: { reasoning: true }, ready: true },
	],
};

test("the agent's models are uRun's text models with room to work: no speech, no perception, ready ones first", () => {
	const models = chatModels(listing);
	assert.deepEqual(models.map(model => model.id), ["qwen3.8-27b:nvfp4", "deepseek-v4.1-flash:fp4"]);
	assert.equal(models[0].contextWindow, 262144);
	assert.equal(models[0].reasoning, true);
	assert.deepEqual(models.map(model => model.input), [["text", "image"], ["text"]]);
	assert.ok(models[0].maxTokens > 0 && models[0].maxTokens <= models[0].contextWindow);
});

test("an unexpected listing yields no models, not a crash", () => {
	assert.deepEqual(chatModels(undefined), []);
	assert.deepEqual(chatModels({ data: "nope" }), []);
	assert.deepEqual(chatModels({ data: [null, { id: 3 }, { id: "x", context_length: "big" }] }), []);
});

type Registered = { name: string; config: Record<string, any> };
const register$ = (env: NodeJS.ProcessEnv) => {
	const seen: Registered[] = [];
	register({ registerProvider: (name, config) => void seen.push({ name, config }) }, env);
	return seen;
};

test("with the uRun key in the environment the key is the agent's model login: one provider on uRun's chat API", () => {
	const [only, ...rest] = register$({ URUN_API_KEY: "urun_sk_x", URUN_BASE_URL: "https://inference.example/" });
	assert.equal(rest.length, 0);
	assert.equal(only.name, "urun");
	assert.equal(only.config.baseUrl, "https://inference.example/v1");
	assert.equal(only.config.api, "openai-completions");
	// The name of the variable, not the key: the key is not in the provider's config.
	assert.equal(only.config.apiKey, "URUN_API_KEY");
	assert.doesNotMatch(JSON.stringify(only.config), /urun_sk_x/);
});

test("a model is offered before the listing answers: omp exits without one, so the app would never open", () => {
	const [only] = register$({ URUN_API_KEY: "urun_sk_x" });
	assert.ok(only.config.models.length > 0);
});

test("without a key there is no provider to offer", () => {
	assert.deepEqual(register$({}), []);
	assert.deepEqual(register$({ URUN_API_KEY: "  " }), []);
});

test("the models come from the key's own listing", async () => {
	const seen: (string | undefined)[] = [];
	let status = 200;
	const server = http.createServer((request, response) => {
		seen.push(request.url, request.headers.authorization);
		response.statusCode = status;
		response.end(JSON.stringify(listing));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	try {
		const [only] = register$({ URUN_API_KEY: "urun_sk_x", URUN_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
		const models = await only.config.fetchDynamicModels("urun_sk_x");
		assert.deepEqual(models.map((model: { id: string }) => model.id), ["qwen3.8-27b:nvfp4", "deepseek-v4.1-flash:fp4"]);
		assert.deepEqual(seen, ["/v1/models", "Bearer urun_sk_x"]);
		// A refusal is an error, so omp asks again later instead of caching an empty list.
		status = 401;
		await assert.rejects(only.config.fetchDynamicModels("urun_sk_x"), /401/);
	} finally {
		server.close();
	}
});

test("the Mac app's agent model says its name and version, on the provider and its listing; anything else does not", async () => {
	const seen: unknown[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request.headers["x-urun-client"]);
		response.end(JSON.stringify(listing));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const env = { URUN_API_KEY: "urun_sk_x", URUN_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
	try {
		for (const client of ["urun-live-mac/9.9.9", undefined]) {
			const [only] = register$(client ? { ...env, URUN_LIVE_CLIENT: client } : env);
			assert.deepEqual(only.config.headers, client ? { "x-urun-client": client } : {});
			await only.config.fetchDynamicModels("urun_sk_x");
		}
		assert.deepEqual(seen, ["urun-live-mac/9.9.9", undefined]);
	} finally {
		server.close();
	}
});
