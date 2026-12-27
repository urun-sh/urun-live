import * as assert from "node:assert/strict";
import { test } from "node:test";

import { versionFromTag } from "../scripts/tag-version.mjs";

test("an app-v tag build takes the tag's version", () => {
	assert.equal(versionFromTag({ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "app-v0.1.2" }), "0.1.2");
	assert.equal(versionFromTag({ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "app-v1.0.0-rc.1" }), "1.0.0-rc.1");
});

test("anything else leaves package.json's version alone", () => {
	for (const env of [
		{},
		{ GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "app-v0.1.2" },
		{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v0.1.2" },
		{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "app-v0.1" },
		{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "app-v0.1.2/../x" },
		{ GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "71/merge" },
	]) assert.equal(versionFromTag(env), undefined);
});
