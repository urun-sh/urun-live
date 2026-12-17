#!/usr/bin/env node
// The ffmpeg the app ships, so screen share and the camera work on a Mac with nothing installed:
// a pinned build from eugeneware/ffmpeg-static's release (static, with libx264, which the screen
// share's encoder needs), checked against the SHA-256 pinned here. after-pack.cjs puts it in the
// app's resources as ffmpeg/ffmpeg (ffmpeg/ffmpeg.exe on Windows), with its license and README (the
// build's own account of its source); src/main.ts puts that folder first on the omp's PATH.
//
// `node scripts/stage-ffmpeg.mjs` stages this machine's binary in build/ffmpeg, for `npm start`.
// Downloads are cached in build/ffmpeg-cache/<release>.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

/** The release tag at https://github.com/eugeneware/ffmpeg-static/releases. */
export const FFMPEG_RELEASE = "b6.1.1";
/** SHA-256 of each platform's gzipped binary, license and README, as downloaded from that release. */
const SHA256 = {
	"darwin-arm64": {
		binary: "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
		license: "cb48bf09a11f5fb576cddb0431c8f5ed0a60157a9ec942adffc13907cbe083f2",
		readme: "05ba4b92c96605434b1aaae3eedf5a2c280c9607bf78ffca9a5b536d9af2dc6a",
	},
	"darwin-x64": {
		binary: "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106",
		license: "2e1d16c72fd74e12063776371da757322f8b77589386532f4fd8634bde7de1af",
		readme: "e88a0325f8e5b75210355e37341824f074d3cd82def2125be54c914b62848a36",
	},
	"linux-arm64": {
		binary: "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
		license: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903",
		readme: "d6777d2fd276b23f0ac6666fa619e88ffe4826521881c7ff83836e30cb4acec2",
	},
	"linux-x64": {
		binary: "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
		license: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903",
		readme: "72f4b1b06d419d22ace6e7cc75f06826f90737345aa0b1736158929f4aacc537",
	},
	"win32-x64": {
		binary: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
		license: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903",
		readme: "a636a7183c58006351acbaf35303c0ed85c6e1320fd4e80de453ba6157de6311",
	},
};

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The binary's name inside the app: what src/ffmpeg.ts looks for. */
export const ffmpegName = platform => (platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

const sha256 = async source => {
	const hash = createHash("sha256");
	await pipeline(source, hash);
	return hash.digest("hex");
};

async function fetchVerified(target, asset, expected) {
	const file = path.join(app, "build", "ffmpeg-cache", FFMPEG_RELEASE, asset);
	if (fs.existsSync(file) && (await sha256(fs.createReadStream(file))) === expected) return file;

	const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE}/${asset}`;
	const response = await fetch(url);
	if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.download`;
	await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
	const actual = await sha256(fs.createReadStream(temp));
	if (actual !== expected) {
		fs.rmSync(temp, { force: true });
		throw new Error(`${url}: SHA-256 ${actual}, pinned ${expected} (${target})`);
	}
	fs.renameSync(temp, file);
	return file;
}

/** Unpacks the pinned ffmpeg for `platform`/`arch` (Node's names), with its license and README, into `dir`. */
export async function stageFfmpeg(platform, arch, dir) {
	const target = `${platform}-${arch}`;
	const pinned = SHA256[target];
	if (!pinned) throw new Error(`no pinned ffmpeg ${FFMPEG_RELEASE} build for ${target}`);
	const binary = await fetchVerified(target, `ffmpeg-${target}.gz`, pinned.binary);
	const license = await fetchVerified(target, `${target}.LICENSE`, pinned.license);
	const readme = await fetchVerified(target, `${target}.README`, pinned.readme);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	const out = path.join(dir, ffmpegName(platform));
	await pipeline(fs.createReadStream(binary), createGunzip(), fs.createWriteStream(out, { mode: 0o755 }));
	fs.chmodSync(out, 0o755);
	fs.copyFileSync(license, path.join(dir, "LICENSE"));
	fs.copyFileSync(readme, path.join(dir, "README"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = path.join(app, "build", "ffmpeg");
	await stageFfmpeg(process.platform, process.arch, dir);
	console.log(`staged ffmpeg ${FFMPEG_RELEASE} for ${process.platform}-${process.arch} in ${path.relative(app, dir)}`);
}
