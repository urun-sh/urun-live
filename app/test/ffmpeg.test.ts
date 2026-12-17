import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ffmpegName, withFfmpegOnPath } from "../src/ffmpeg.ts";

const dirWith = (platform: NodeJS.Platform, present: boolean) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-ffmpeg-"));
	if (present) fs.writeFileSync(path.join(dir, ffmpegName(platform)), "");
	return dir;
};

test("the bundled ffmpeg goes first on PATH, so the extension finds it before any other", () => {
	const dir = dirWith("linux", true);
	const env = withFfmpegOnPath({ PATH: "/usr/bin:/bin", HOME: "/h" }, dir, "linux");
	assert.equal(env.PATH, `${dir}${path.delimiter}/usr/bin:/bin`);
	assert.equal(env.HOME, "/h");
});

test("Windows spells the variable Path, and the program ffmpeg.exe", () => {
	assert.equal(ffmpegName("win32"), "ffmpeg.exe");
	const dir = dirWith("win32", true);
	const env = withFfmpegOnPath({ Path: "C:\\Windows" }, dir, "win32");
	assert.equal(env.Path, `${dir}${path.delimiter}C:\\Windows`);
	assert.equal(env.PATH, undefined);
});

test("no bundled ffmpeg leaves PATH alone, and a missing PATH becomes just the folder", () => {
	const empty = dirWith("linux", false);
	assert.deepEqual(withFfmpegOnPath({ PATH: "/usr/bin" }, empty, "linux"), { PATH: "/usr/bin" });
	const dir = dirWith("linux", true);
	assert.equal(withFfmpegOnPath({}, dir, "linux").PATH, dir);
});
