import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ffmpegName, h264EncoderFor, withBundledFfmpeg } from "../src/ffmpeg.ts";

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

test("the extension is told the H.264 encoder an LGPL build has: VideoToolbox on a Mac, OpenH264 elsewhere", () => {
	assert.equal(h264EncoderFor("darwin"), "h264_videotoolbox");
	assert.equal(h264EncoderFor("win32"), "libopenh264");
	assert.equal(h264EncoderFor("linux"), "libopenh264");
	assert.equal(withBundledFfmpeg({}, rootWith("darwin", true), "darwin").URUN_LIVE_H264_ENCODER, "h264_videotoolbox");
	assert.equal(withBundledFfmpeg({}, rootWith("linux", true), "linux").URUN_LIVE_H264_ENCODER, "libopenh264");
});

test("an encoder the caller named is kept", () => {
	const env = withBundledFfmpeg({ URUN_LIVE_H264_ENCODER: "libx264" }, rootWith("linux", true), "linux");
	assert.equal(env.URUN_LIVE_H264_ENCODER, "libx264");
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
