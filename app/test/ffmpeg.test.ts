import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ffmpegName, withBundledFfmpeg } from "../src/ffmpeg.ts";

const rootWith = (platform: NodeJS.Platform, present: boolean) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-ffmpeg-"));
	fs.mkdirSync(path.join(root, "bin"));
	if (present) fs.writeFileSync(path.join(root, "bin", ffmpegName(platform)), "");
	return root;
};

test("the bundled ffmpeg's bin goes first on PATH, so the extension finds it before any other", () => {
	const root = rootWith("linux", true);
	const env = withBundledFfmpeg({ PATH: "/usr/bin:/bin", HOME: "/h" }, root, "linux");
	assert.equal(env.PATH, `${path.join(root, "bin")}${path.delimiter}/usr/bin:/bin`);
	assert.equal(env.HOME, "/h");
});

test("the encoder is the extension's to pick from what the bundled ffmpeg has, so the environment gets only the PATH", () => {
	const env = withBundledFfmpeg({ PATH: "/usr/bin" }, rootWith("linux", true), "linux");
	assert.deepEqual(Object.keys(env), ["PATH"]);
});

test("Windows spells the variable Path, and the program ffmpeg.exe", () => {
	assert.equal(ffmpegName("win32"), "ffmpeg.exe");
	const root = rootWith("win32", true);
	const env = withBundledFfmpeg({ Path: "C:\\Windows" }, root, "win32");
	assert.equal(env.Path, `${path.join(root, "bin")}${path.delimiter}C:\\Windows`);
	assert.equal(env.PATH, undefined);
});

test("no bundled ffmpeg leaves the environment alone, and a missing PATH becomes just its bin", () => {
	const empty = rootWith("linux", false);
	const before = { PATH: "/usr/bin" };
	assert.deepEqual(withBundledFfmpeg(before, empty, "linux"), { PATH: "/usr/bin" });
	const root = rootWith("linux", true);
	assert.equal(withBundledFfmpeg({}, root, "linux").PATH, path.join(root, "bin"));
});
