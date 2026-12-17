#!/usr/bin/env node
// The ffmpeg the app ships, so screen share and the camera work on a Mac with nothing installed.
// It is an LGPL build: no libx264 or any other GPL or non-free part, because the app is MIT and
// ships to the public. It is dynamically linked, so a recipient can replace the libraries with a
// build of their own. H.264 is encoded by VideoToolbox on macOS (the system's encoder) and by
// OpenH264 on Linux and Windows (src/h264-encoder.ts picks them through URUN_LIVE_H264_ENCODER).
//
//   Linux, Windows  a pinned BtbN/FFmpeg-Builds "lgpl-shared" archive (their month-end releases are
//                   kept), checked against the SHA-256 pinned here.
//   macOS           FFmpeg's own release tarball (pinned SHA-256), configured and built here for
//                   the target arch with `--enable-shared` and no GPL parts: nobody publishes an
//                   LGPL macOS build.
//
// Layout under `dir`, which src/main.ts puts `bin/` of first on the agent's PATH:
//   bin/ffmpeg[.exe]   (+ the DLLs on Windows)
//   lib/               the shared libraries (Linux, macOS)
//   LICENSE.txt        the LGPL
//   NOTICE.txt         what this is, where its source is, and the offer of it
//
// `node scripts/stage-ffmpeg.mjs` stages this machine's build in build/ffmpeg, for `npm start`.
// Downloads and the macOS build are cached under build/ffmpeg-cache.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const FFMPEG_VERSION = "8.1.3";

/** FFmpeg's release tarball: the macOS build's source, and the source offered for every platform's. */
const SOURCE = {
	url: `https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz`,
	sha256: "7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3",
};

/** github.com/BtbN/FFmpeg-Builds, the release `tag` (a month-end one, which they keep) built from FFmpeg `commit`. */
const BTBN = {
	tag: "autobuild-2026-11-30-12-45",
	commit: "945159fc5b",
	builds: {
		"linux-x64": { asset: "ffmpeg-n8.1.3-1018-g945159fc5b-linux64-lgpl-shared-8.1.tar.xz", sha256: "179ac9ed630bb93420b17fd21a4c790cf32e10e6a171ea40decff096d103f727" },
		"linux-arm64": { asset: "ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-lgpl-shared-8.1.tar.xz", sha256: "beee96a1bfa055d68367d582e1d260b81c74ae3b9cdc2685d97f47df89e50cc9" },
		"win32-x64": { asset: "ffmpeg-n8.1.3-1018-g945159fc5b-win64-lgpl-shared-8.1.zip", sha256: "ee25bbe9f737686b2184ff119cada3f3db3371e73d9a5839c63feaee84537d4e" },
	},
};

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cache = path.join(app, "build", "ffmpeg-cache");

/** The H.264 encoder of this platform's build (URUN_LIVE_H264_ENCODER; app/src/ffmpeg.ts has the same table). */
export const encoderFor = platform => (platform === "darwin" ? "h264_videotoolbox" : "libopenh264");

const ffmpegName = platform => (platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

const sha256 = async source => {
	const hash = createHash("sha256");
	await pipeline(source, hash);
	return hash.digest("hex");
};

/** `url` in the cache, downloaded if need be, and checked against `expected`. */
async function fetchVerified(url, expected) {
	const file = path.join(cache, expected.slice(0, 12), path.basename(url));
	if (fs.existsSync(file) && (await sha256(fs.createReadStream(file))) === expected) return file;
	const response = await fetch(url);
	if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.download`;
	await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
	const actual = await sha256(fs.createReadStream(temp));
	if (actual !== expected) {
		fs.rmSync(temp, { force: true });
		throw new Error(`${url}: SHA-256 ${actual}, pinned ${expected}`);
	}
	fs.renameSync(temp, file);
	return file;
}

/** Unpacks a .tar.xz or .zip into `into`. Windows' own bsdtar: the `tar` on PATH there may be Git's, which cannot read zip. */
function extract(archive, into) {
	fs.rmSync(into, { recursive: true, force: true });
	fs.mkdirSync(into, { recursive: true });
	const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
	execFileSync(tar, ["-xf", archive, "-C", into], { stdio: "inherit" });
}

/** Copies `from` to `to`, a symlink as the file it points to (the loader asks for a library by its soname), executable. */
const copyFile = (from, to) => {
	fs.copyFileSync(fs.realpathSync(from), to);
	fs.chmodSync(to, 0o755);
};

const SHARED_LIBRARY = /\.(so\.\d+|\d+\.dylib)$/;

function stageSharedLibraries(libDir, to) {
	fs.mkdirSync(to, { recursive: true });
	for (const name of fs.readdirSync(libDir)) if (SHARED_LIBRARY.test(name)) copyFile(path.join(libDir, name), path.join(to, name));
}

function stageFromBtbN(target, platform, dir) {
	const build = BTBN.builds[target];
	return async () => {
		const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${BTBN.tag}/${build.asset}`;
		const archive = await fetchVerified(url, build.sha256);
		const unpacked = path.join(cache, `unpacked-${target}`);
		extract(archive, unpacked);
		const [root] = fs.readdirSync(unpacked);
		const from = path.join(unpacked, root);
		fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
		copyFile(path.join(from, "bin", ffmpegName(platform)), path.join(dir, "bin", ffmpegName(platform)));
		if (platform === "win32") {
			for (const name of fs.readdirSync(path.join(from, "bin"))) if (name.endsWith(".dll")) copyFile(path.join(from, "bin", name), path.join(dir, "bin", name));
		} else {
			stageSharedLibraries(path.join(from, "lib"), path.join(dir, "lib"));
		}
		copyFile(path.join(from, "LICENSE.txt"), path.join(dir, "LICENSE.txt"));
		fs.rmSync(unpacked, { recursive: true, force: true });
		return { how: `BtbN/FFmpeg-Builds release ${BTBN.tag}, ${build.asset} (FFmpeg git ${BTBN.commit})`, license: "the GNU Lesser General Public License, version 3" };
	};
}

const hasNasm = () => spawnSync("nasm", ["-v"], { stdio: "ignore" }).status === 0;

/** FFmpeg's tarball configured for the LGPL, shared, and built for `arch` (the machine's own: no cross build). */
async function buildOnMac(arch, dir) {
	if (arch !== process.arch) throw new Error(`the macOS ffmpeg is built on a Mac of its own arch: this is ${process.arch}, the target ${arch}`);
	const tarball = await fetchVerified(SOURCE.url, SOURCE.sha256);
	const work = path.join(cache, `build-${FFMPEG_VERSION}-${arch}`);
	const prefix = path.join(work, "prefix");
	if (!fs.existsSync(path.join(prefix, "bin", "ffmpeg"))) {
		extract(tarball, work);
		const source = path.join(work, `ffmpeg-${FFMPEG_VERSION}`);
		const configure = [
			"--prefix=" + prefix,
			"--enable-shared", "--disable-static",
			// The libraries find each other next to the program, wherever the app is.
			"--install-name-dir=@loader_path/../lib",
			"--extra-cflags=-mmacosx-version-min=11.0", "--extra-ldflags=-mmacosx-version-min=11.0",
			"--disable-gpl", "--disable-nonfree", "--disable-doc", "--disable-debug", "--disable-ffplay", "--disable-ffprobe",
			// Only what the app needs, and nothing a Homebrew on the machine could add.
			"--disable-autodetect", "--enable-videotoolbox", "--enable-audiotoolbox", "--enable-avfoundation", "--enable-zlib",
			...(arch === "x64" && !hasNasm() ? ["--disable-x86asm"] : []),
		];
		execFileSync("./configure", configure, { cwd: source, stdio: "inherit" });
		execFileSync("make", ["-j", String(os.availableParallelism())], { cwd: source, stdio: "inherit" });
		execFileSync("make", ["install"], { cwd: source, stdio: "inherit" });
		fs.copyFileSync(path.join(source, "COPYING.LGPLv2.1"), path.join(prefix, "LICENSE.txt"));
	}
	fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
	copyFile(path.join(prefix, "bin", "ffmpeg"), path.join(dir, "bin", "ffmpeg"));
	stageSharedLibraries(path.join(prefix, "lib"), path.join(dir, "lib"));
	copyFile(path.join(prefix, "LICENSE.txt"), path.join(dir, "LICENSE.txt"));
	return { how: `FFmpeg ${FFMPEG_VERSION}, built from its release tarball for macOS ${arch}`, license: "the GNU Lesser General Public License, version 2.1 or later" };
}

function notice(platform, arch, { how, license }) {
	const encoder = encoderFor(platform);
	return `FFmpeg in uRun Live
===================

uRun Live includes FFmpeg (https://ffmpeg.org), Copyright (c) the FFmpeg developers, under ${license}. The text is in LICENSE.txt.
This build has no GPL or non-free part: it has no libx264 and was not configured with --enable-gpl or --enable-nonfree.

What it is:   ${how}
Target:       ${platform} ${arch}
H.264:        ${encoder}${encoder === "libopenh264" ? " (OpenH264, BSD-2-Clause licensed, compiled into FFmpeg's libavcodec by the build's maintainer)" : " (Apple VideoToolbox, the system's encoder)"}

It is linked dynamically. The program is bin/ffmpeg${platform === "win32" ? ".exe" : ""} and it loads the FFmpeg libraries ${platform === "win32" ? "(the DLLs) beside it in bin/" : "in lib/"}. You may replace them with libraries built from the same or a modified FFmpeg source and run uRun Live with them.

Source code
-----------
FFmpeg ${FFMPEG_VERSION}:  ${SOURCE.url}  (SHA-256 ${SOURCE.sha256})
${platform === "darwin" ? "" : `This build:  https://github.com/BtbN/FFmpeg-Builds/tree/${BTBN.tag}  (its scripts and patches), FFmpeg git commit ${BTBN.commit} at https://git.ffmpeg.org/ffmpeg.git\n`}${platform === "darwin" ? "Configure options: see scripts/stage-ffmpeg.mjs in https://github.com/urun-sh/urun-live (app/scripts).\n" : ""}
Written offer: for three years from the date you received this app, uRun will send the complete corresponding source of the FFmpeg in it, and of any other LGPL component, to anyone who asks in an issue at https://github.com/urun-sh/urun-live/issues, for no more than the cost of sending it.
`;
}

/** Stages the LGPL ffmpeg for `platform`/`arch` (Node's names) into `dir`, replacing what is there. */
export async function stageFfmpeg(platform, arch, dir) {
	const target = `${platform}-${arch}`;
	if (platform !== "darwin" && !BTBN.builds[target]) throw new Error(`no pinned LGPL ffmpeg build for ${target}`);
	if (platform === "darwin" && !["arm64", "x64"].includes(arch)) throw new Error(`no ffmpeg build for ${target}`);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	const details = platform === "darwin" ? await buildOnMac(arch, dir) : await stageFromBtbN(target, platform, dir)();
	fs.writeFileSync(path.join(dir, "NOTICE.txt"), notice(platform, arch, details));
	if (platform === process.platform && arch === process.arch) verify(platform, dir);
}

/** What the staged program says about itself: not GPL, and it has the H.264 encoder and the MJPEG decoder the call needs. */
function verify(platform, dir) {
	const ffmpeg = path.join(dir, "bin", ffmpegName(platform));
	const run = args => execFileSync(ffmpeg, ["-hide_banner", ...args], { encoding: "utf8" });
	const version = execFileSync(ffmpeg, ["-version"], { encoding: "utf8" });
	if (/--enable-(gpl|nonfree|libx264|libx265|libxvid)\b/.test(version)) throw new Error(`the staged ffmpeg is not LGPL: ${version.match(/configuration:.*/)?.[0]}`);
	const encoders = run(["-encoders"]);
	if (!encoders.includes(encoderFor(platform))) throw new Error(`the staged ffmpeg has no ${encoderFor(platform)} encoder`);
	if (/\blibx264\b/.test(encoders)) throw new Error("the staged ffmpeg has libx264");
	if (!/\bmjpeg\b/.test(run(["-decoders"]))) throw new Error("the staged ffmpeg cannot decode MJPEG");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = path.join(app, "build", "ffmpeg");
	await stageFfmpeg(process.platform, process.arch, dir);
	console.log(`staged ffmpeg ${FFMPEG_VERSION} (LGPL) for ${process.platform}-${process.arch} in ${path.relative(app, dir)}`);
}
