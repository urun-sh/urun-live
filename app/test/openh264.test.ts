// node --test: Cisco's OpenH264 binary is installed only when it is the pinned one, and the link ffmpeg opens follows the user's choice.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { install, isInstalled, linkPath, OPENH264_BUILDS, OPENH264_VERSION, setEnabled } from "../src/openh264.ts";

// A stand-in for Cisco's file: 1 KB of known bytes, bzip2-compressed, with its two hashes.
const ARCHIVE = Buffer.from(
	"QlpoOTFBWSZTWfFLYrYAAiXVgAAQQAQDBDJtnqCwANgFGjIGjTI0KNGQNGmRoFKqT9ITanpoZPVPAn0mhOCeiaieCYJwTsTJNibE2E3JyTyT2TQTBNSak6EwTgmSfgm5MEwTBOSexOSYJ2JsToTJMk4JuTuTuTQn8TcmhMk/xdyRThQkPFLYrYA=",
	"base64",
);
const builds = { x64: { file: "libopenh264-test.8.so.bz2", archiveSha256: "024eb9515ac2e62bdf62eafee89067956a6a0d28e81384a3abf54766e74cbb8f", sha256: "7663288cc5a217292e3deab20b22380cc26afb53961e7b1e0dfb361898ae70e4" } };
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-openh264-"));

describe("install", () => {
	it("downloads from Cisco, verifies both hashes, and leaves one executable library", async () => {
		const dir = temp();
		const urls: string[] = [];
		await install(dir, "x64", async url => (urls.push(url), new Uint8Array(ARCHIVE)), builds);
		assert.deepEqual(urls, ["https://ciscobinary.openh264.org/libopenh264-test.8.so.bz2"]);
		assert.deepEqual(fs.readdirSync(dir), ["libopenh264-test.8.so"]);
		// Windows has no execute bit; the app only installs this on Linux.
		if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "libopenh264-test.8.so")).mode & 0o777, 0o755);
		assert.ok(isInstalled(dir, "x64", builds));
	});

	it("does not download again once the pinned library is there", async () => {
		const dir = temp();
		await install(dir, "x64", async () => new Uint8Array(ARCHIVE), builds);
		await install(dir, "x64", async () => assert.fail("downloaded again"), builds);
	});

	it("refuses a download that is not the pinned file, and keeps nothing", async () => {
		const dir = temp();
		const tampered = new Uint8Array(ARCHIVE);
		tampered[40] ^= 1;
		await assert.rejects(install(dir, "x64", async () => tampered, builds), /SHA-256 differs/);
		await assert.rejects(install(dir, "x64", async () => new Uint8Array(), builds), /SHA-256 differs/);
		assert.deepEqual(fs.readdirSync(dir), []);
	});

	it("refuses an archive that unpacks to something else", async () => {
		const dir = temp();
		const wrong = { x64: { ...builds.x64, sha256: "0".repeat(64) } };
		await assert.rejects(install(dir, "x64", async () => new Uint8Array(ARCHIVE), wrong), /unpack/);
		assert.deepEqual(fs.readdirSync(dir), []);
	});

	it("names no binary for an architecture Cisco publishes none for", async () => {
		await assert.rejects(install(temp(), "ia32", async () => new Uint8Array()), /no OpenH264 binary for ia32/);
	});

	it("replaces a library that was changed on disk", async () => {
		const dir = temp();
		await install(dir, "x64", async () => new Uint8Array(ARCHIVE), builds);
		fs.appendFileSync(path.join(dir, "libopenh264-test.8.so"), "x");
		assert.equal(isInstalled(dir, "x64", builds), false);
		await install(dir, "x64", async () => new Uint8Array(ARCHIVE), builds);
		assert.ok(isInstalled(dir, "x64", builds));
	});
});

describe("setEnabled", () => {
	it("makes the link ffmpeg opens only while the user has it on and the library is verified", async () => {
		const dir = temp();
		assert.throws(() => setEnabled(dir, "x64", true, builds), /not downloaded/);
		await install(dir, "x64", async () => new Uint8Array(ARCHIVE), builds);
		setEnabled(dir, "x64", true, builds);
		assert.equal(fs.realpathSync(linkPath(dir)), fs.realpathSync(path.join(dir, "libopenh264-test.8.so")));
		setEnabled(dir, "x64", false, builds);
		assert.equal(fs.existsSync(linkPath(dir)), false);
		setEnabled(dir, "x64", true, builds);
		assert.ok(fs.existsSync(linkPath(dir)));
	});
});

describe("the pinned builds", () => {
	it("are Cisco's, one per Linux architecture", () => {
		assert.deepEqual(Object.keys(OPENH264_BUILDS).sort(), ["arm64", "x64"]);
		for (const build of Object.values(OPENH264_BUILDS)) {
			assert.match(build.file, new RegExp(`^libopenh264-${OPENH264_VERSION.replaceAll(".", "\\.")}-linux.*\\.8\\.so\\.bz2$`));
			assert.match(build.archiveSha256, /^[0-9a-f]{64}$/);
			assert.match(build.sha256, /^[0-9a-f]{64}$/);
		}
	});
});
