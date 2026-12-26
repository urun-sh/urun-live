import * as assert from "node:assert/strict";
import { test } from "node:test";

import { AnswerError, newerVersion } from "../src/updates.ts";

const listing = (...releases: [tag: string, over?: object][]) =>
	(async () => Response.json(releases.map(([tag_name, over]) => ({ tag_name, draft: false, prerelease: false, ...over })))) as unknown as typeof fetch;

test("the newest published app version is found among the repository's other releases", async () => {
	const releases = listing(["vectorcraft-v9.0.0"], ["urun-live-app-v0.9.0"], ["urun-live-app-v0.10.0"], ["urun-live-app-v1.0.0", { prerelease: true }], ["urun-live-app-v2.0.0", { draft: true }]);
	assert.equal(await newerVersion("0.5.2", releases), "0.10.0");
	assert.equal(await newerVersion("0.10.0", releases), undefined);
	assert.equal(await newerVersion("0.11.0", releases), undefined);
});

test("no release of the app is no news, and no answer is an error", async () => {
	assert.equal(await newerVersion("0.5.2", listing(["vectorcraft-v9.0.0"])), undefined);
	await assert.rejects(newerVersion("0.5.2", (async () => new Response("", { status: 403 })) as unknown as typeof fetch), (error: Error) => error instanceof AnswerError && /403/.test(error.message));
});
