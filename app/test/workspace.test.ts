import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { resolveWorkspace } from "../src/workspace.ts";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-workspace-"));

test("a fresh Mac with no setting gets a default workspace, created for it, and is never asked", () => {
	const defaultDir = path.join(scratch(), "Application Support", "uRun Live", "workspace");
	assert.equal(resolveWorkspace({ defaultDir }), defaultDir);
	assert.ok(fs.statSync(defaultDir).isDirectory());
});

test("a chosen folder is used while it exists; once it is gone the default takes over", () => {
	const root = scratch();
	const chosen = path.join(root, "chosen");
	const defaultDir = path.join(root, "workspace");
	fs.mkdirSync(chosen);
	assert.equal(resolveWorkspace({ saved: chosen, defaultDir }), chosen);
	assert.equal(fs.existsSync(defaultDir), false);
	fs.rmdirSync(chosen);
	assert.equal(resolveWorkspace({ saved: chosen, defaultDir }), defaultDir);
	assert.ok(fs.statSync(defaultDir).isDirectory());
});

test("a saved path that is a file is not a workspace", () => {
	const root = scratch();
	const file = path.join(root, "file");
	fs.writeFileSync(file, "");
	assert.equal(resolveWorkspace({ saved: file, defaultDir: path.join(root, "workspace") }), path.join(root, "workspace"));
});

test("URUN_LIVE_WORKSPACE wins over everything", () => {
	assert.equal(resolveWorkspace({ fromEnv: " /somewhere ", saved: scratch(), defaultDir: scratch() }), "/somewhere");
});
