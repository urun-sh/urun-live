import * as assert from "node:assert/strict";
import { test } from "node:test";

import { creditsLeft, readAccount } from "../src/account.ts";

const answering = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("an account's credits are read; one that is not charged has none to run out of", async () => {
	assert.deepEqual(await readAccount("k", answering(200, { credits: { available_credits: 812.7, exempt: false } })), { credits: 812 });
	assert.deepEqual(await readAccount("k", answering(200, { credits: { available_credits: "-3", exempt: false } })), { credits: -3 });
	assert.deepEqual(await readAccount("k", answering(200, { credits: { available_credits: 0, exempt: true } })), { credits: null });
});

test("a key uRun does not know is rejected; no answer about credits does not stop a call", async () => {
	assert.equal(await readAccount("k", answering(401)), "rejected");
	assert.equal(await readAccount("k", answering(503)), undefined);
	assert.equal(await readAccount("k", answering(200, {})), undefined);
	const offline = (async () => {
		throw new TypeError("fetch failed");
	}) as unknown as typeof fetch;
	assert.equal(await readAccount("k", offline), undefined);
});

test("credits are said as minutes of talking", () => {
	assert.equal(creditsLeft(1000), "1,000 credits, about 10 minutes of talking");
	assert.equal(creditsLeft(150), "150 credits, about 1 minute of talking");
	assert.equal(creditsLeft(40), "40 credits, less than a minute of talking");
});
