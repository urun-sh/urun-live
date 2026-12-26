#!/usr/bin/env node
// The ffmpeg the app ships, so screen share and the camera work on a machine with nothing installed.
// It is an LGPL build: no libx264 or any other GPL or non-free part, because the app is MIT and ships
// to the public, and no H.264 encoder compiled in from a third party's source: the encoder is the
// operating system's.
//
//   macOS    h264_videotoolbox, Apple's.
//   Windows  h264_mf, Media Foundation's: the encoder Windows itself has.
//   Linux    libopenh264, which is OpenH264 as Cisco publishes it as a binary: Cisco covers that
//            binary's H.264 patent licence only when the app downloads it to the user's device (app/src/openh264.ts
//            does, and checks its SHA-256), so it is not in the app. What is in the app is scripts/openh264-loader.c,
//            built under the name and soname of OpenH264's library (libopenh264.so.8), which ffmpeg links to
//            and which opens Cisco's binary from URUN_OPENH264_LIBRARY when an encoder is made.
//
// All three are FFmpeg's own release tarball (pinned SHA-256), configured and built here for the target
// with `--enable-shared` and no GPL part: nobody publishes an LGPL build without a compiled-in OpenH264
// for these systems. Linux needs gcc, make and pkg-config, macOS the Xcode tools, Windows MSYS2 (which GitHub's
// Windows runners have; its gcc, make and nasm are installed with pacman if need be).
//
// Layout under `dir`, which src/main.ts puts `bin/` of first on the agent's PATH:
//   bin/ffmpeg[.exe]   (+ the DLLs on Windows)
//   lib/               the shared libraries (Linux, macOS), and on Linux the loader
//   LICENSE.txt        the LGPL
//   NOTICE.txt         what this is, where its source is, the offer of it, and on Linux Cisco's licence text
//
// `node scripts/stage-ffmpeg.mjs` stages this machine's build in build/ffmpeg, for `npm start`.
// Downloads and builds are cached under build/ffmpeg-cache.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const FFMPEG_VERSION = "8.1.3";

/** FFmpeg's release tarball: what every platform's build is made from, and the source offered. */
const SOURCE = {
	url: `https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz`,
	sha256: "7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3",
};

/**
 * OpenH264's API headers (BSD-2-Clause), for building the loader and ffmpeg's libopenh264 encoder against it: the
 * types and the three entry points, nothing of the codec. The version is that of the binary src/openh264.ts downloads.
 */
const OPENH264_HEADERS = {
	version: "2.6.0",
	base: "https://raw.githubusercontent.com/cisco/openh264/v2.6.0/codec/api/wels/",
	files: {
		"codec_api.h": "21f29b20c24f7c7946f2e243d0bc2532fb3542f6c28af338209477e70d9036c9",
		"codec_app_def.h": "a40581a24263866dca19911928f7bc4eb354ff78d9dd56dbf0f55fc4fd923726",
		"codec_def.h": "f974d269b5935e8dc7265b8bfc02f60e5185b4d6165d30541d2758a4506f1979",
		"codec_ver.h": "9a241e20b7c9221a5786cccd9eae3afed91afba3525b5b9b16c2101976516f94",
	},
};

/** What Cisco's licence has the app show where the user controls its binary (app/src/openh264.ts). */
const OPENH264_CREDIT = "OpenH264 Video Codec provided by Cisco Systems, Inc.";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cache = path.join(app, "build", "ffmpeg-cache");

/** The H.264 encoder of this platform's build (src/h264-encoder.ts picks it from what ffmpeg lists). */
export const encoderFor = platform => ({ darwin: "h264_videotoolbox", win32: "h264_mf", linux: "libopenh264" })[platform];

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

/** Unpacks a .tar.xz into `into` (not on Windows: see build). */
function extract(archive, into) {
	fs.rmSync(into, { recursive: true, force: true });
	fs.mkdirSync(into, { recursive: true });
	execFileSync("tar", ["-xf", archive, "-C", into], { stdio: "inherit" });
}

/** libxcb's headers, which x11grab (the Linux screen share) is built on: without them ffmpeg builds with no screen capture. */
function requireXcb() {
	const found = () => ["xcb", "xcb-shm", "xcb-xfixes", "xcb-shape"].every(name => has("pkg-config", ["--exists", name]));
	const packages = ["libxcb1-dev", "libxcb-shm0-dev", "libxcb-xfixes0-dev", "libxcb-shape0-dev"];
	// GitHub's Ubuntu runners come without them and give sudo without a password.
	if (!found() && process.env.GITHUB_ACTIONS) execFileSync("sudo", ["apt-get", "install", "-y", "--no-install-recommends", ...packages], { stdio: "inherit" });
	if (!found()) throw new Error(`libxcb's headers are needed to build ffmpeg on Linux (apt install ${packages.join(" ")})`);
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

const has = (command, args) => spawnSync(command, args, { stdio: "ignore" }).status === 0;
const hasNasm = () => has("nasm", ["-v"]);
const FFMPEG_LIBRARIES = ["avcodec", "avdevice", "avfilter", "avformat", "avutil", "swresample", "swscale"];

/** The options every build has: LGPL, shared, and only what the app needs, nothing a package on the machine could add. */
const COMMON = ["--enable-shared", "--disable-static", "--disable-gpl", "--disable-nonfree", "--disable-doc", "--disable-debug", "--disable-ffplay", "--disable-ffprobe", "--disable-autodetect"];

/**
 * Linux: the loader built under OpenH264's name and soname, with the pkg-config file ffmpeg's configure
 * finds it by. Returns the directory of that file, and notes the loader's file in `<work>/loader-library` to stage in lib/.
 */
async function buildLoader(work) {
	const headers = path.join(work, "openh264-include", "wels");
	fs.mkdirSync(headers, { recursive: true });
	for (const [name, hash] of Object.entries(OPENH264_HEADERS.files)) fs.copyFileSync(await fetchVerified(OPENH264_HEADERS.base + name, hash), path.join(headers, name));
	const loaderDir = path.join(work, "openh264-loader");
	fs.mkdirSync(loaderDir, { recursive: true });
	const soname = "libopenh264.so.8";
	execFileSync(process.env.CC || "cc", ["-shared", "-fPIC", "-O2", "-Wall", "-I", path.join(work, "openh264-include"), `-Wl,-soname,${soname}`, "-o", path.join(loaderDir, soname), path.join(app, "scripts", "openh264-loader.c"), "-ldl", "-lpthread"], { stdio: "inherit" });
	fs.rmSync(path.join(loaderDir, "libopenh264.so"), { force: true });
	fs.symlinkSync(soname, path.join(loaderDir, "libopenh264.so"));
	fs.writeFileSync(path.join(loaderDir, "openh264.pc"), `Name: openh264\nDescription: OpenH264's entry points, opened from Cisco's binary at run time\nVersion: ${OPENH264_HEADERS.version}\nLibs: -L${loaderDir} -lopenh264\nCflags: -I${path.join(work, "openh264-include")}\n`);
	fs.writeFileSync(path.join(work, "loader-library"), path.join(loaderDir, soname));
	return { pkgConfigPath: loaderDir };
}

/** What MSYS2's shell is told, as the one script a Windows build runs. */
const WINDOWS_BUILD = `set -euxo pipefail
pacman -S --noconfirm --needed make diffutils mingw-w64-x86_64-gcc mingw-w64-x86_64-nasm
mkdir -p "$(cygpath -u "$UNPACKED")"
tar -xf "$(cygpath -u "$TARBALL")" -C "$(cygpath -u "$UNPACKED")"
cd "$(cygpath -u "$SRC")"
./configure --prefix="$(cygpath -u "$PREFIX")" ${COMMON.join(" ")} --enable-mediafoundation --enable-d3d11va --disable-pthreads --enable-w32threads --extra-ldflags=-static-libgcc
make -j"$JOBS"
make install
`;

/** FFmpeg's tarball configured for the LGPL, shared, built for `platform`/`arch` (the machine's own: no cross build), and installed under `<work>/prefix`. */
async function build(platform, arch, work) {
	const prefix = path.join(work, "prefix");
	const loader = platform === "linux" ? await buildLoader(work) : undefined;
	if (fs.existsSync(path.join(prefix, "bin", ffmpegName(platform)))) return prefix;
	const unpacked = path.join(work, "src");
	const tarball = await fetchVerified(SOURCE.url, SOURCE.sha256);
	// Windows' own tar.exe waits forever for an xz program it does not have: MSYS2's tar unpacks it there.
	if (platform !== "win32") extract(tarball, unpacked);
	const source = path.join(unpacked, `ffmpeg-${FFMPEG_VERSION}`);
	const jobs = String(os.availableParallelism());
	if (platform === "win32") {
		const msys = process.env.MSYS2_ROOT || "C:\\msys64";
		execFileSync(path.join(msys, "usr", "bin", "bash.exe"), ["-lc", WINDOWS_BUILD], {
			stdio: "inherit",
			env: { ...process.env, MSYSTEM: "MINGW64", CHERE_INVOKING: "1", TARBALL: tarball, UNPACKED: unpacked, SRC: source, PREFIX: prefix, JOBS: jobs },
			timeout: 40 * 60_000,
		});
	} else {
		const env = { ...process.env };
		const asm = arch === "x64" && !hasNasm() ? ["--disable-x86asm"] : [];
		let configure;
		const makeVars = [];
		if (platform === "darwin") {
			configure = [
				...COMMON,
				// The libraries find each other next to the program, wherever the app is.
				"--install-name-dir=@loader_path/../lib",
				"--extra-cflags=-mmacosx-version-min=11.0", "--extra-ldflags=-mmacosx-version-min=11.0",
				"--enable-videotoolbox", "--enable-audiotoolbox", "--enable-avfoundation", "--enable-zlib", ...asm,
			];
		} else if (platform === "linux") {
			if (!has("pkg-config", ["--version"])) throw new Error("pkg-config is needed to build ffmpeg on Linux (apt install pkg-config)");
			requireXcb();
			env.PKG_CONFIG_PATH = [loader.pkgConfigPath, process.env.PKG_CONFIG_PATH].filter(Boolean).join(":");
			configure = [
				...COMMON,
				// The encoder is Cisco's, opened by the loader. ffmpeg's own decoder reads H.264; OpenH264's decoder is left out (the loader has no decoder).
				"--enable-libopenh264", "--disable-decoder=libopenh264",
				...(has("pkg-config", ["--exists", "zlib"]) ? ["--enable-zlib"] : []),
				// x11grab, the screen share of a desktop.
				"--enable-libxcb",
				...asm,
			];
		} else {
			throw new Error(`no ffmpeg build for ${platform}`);
		}
		execFileSync("./configure", [`--prefix=${prefix}`, ...configure], { cwd: source, stdio: "inherit", env });
		if (platform === "linux") {
			// The program and the libraries find the libraries next to them (bin/../lib, and their own directory), wherever the app is. The libraries
			// need an rpath of their own: a RUNPATH, which is what GNU ld writes, is not read for a library's dependencies by the program that loads it.
			// $ORIGIN must reach the linker as it is, so it is quoted for the shell make runs it in, and escaped for make: once for the program, whose
			// link line make expands once, and four times for the libraries' (their rules are expanded twice, by $(eval)). Makefile's own -L flags are
			// repeated, since a variable given to make replaces the Makefile's.
			const config = fs.readFileSync(path.join(source, "ffbuild", "config.mak"), "utf8");
			const configured = name => config.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? "";
			const own = FFMPEG_LIBRARIES.map(name => `-Llib${name}`).join(" ");
			makeVars.push(
				`LDFLAGS=${own} ${configured("LDFLAGS")}`,
				`LDEXEFLAGS=${configured("LDEXEFLAGS")} -Wl,-rpath,'$$ORIGIN/../lib' -Wl,-rpath,'$$ORIGIN'`,
				`LDSOFLAGS=${configured("LDSOFLAGS")} -Wl,-rpath,'$$$$ORIGIN'`,
			);
		}
		execFileSync("make", ["-j", jobs, ...makeVars], { cwd: source, stdio: "inherit", env });
		execFileSync("make", ["install", ...makeVars], { cwd: source, stdio: "inherit", env });
	}
	fs.copyFileSync(path.join(source, "COPYING.LGPLv2.1"), path.join(prefix, "LICENSE.txt"));
	fs.rmSync(unpacked, { recursive: true, force: true });
	return prefix;
}

const LICENSE = "the GNU Lesser General Public License, version 2.1 or later";

const H264_NOTES = {
	darwin: "h264_videotoolbox (Apple VideoToolbox, the encoder macOS has)",
	win32: "h264_mf (Media Foundation, the H.264 encoder Windows has)",
	linux: `libopenh264: ffmpeg's encoder for OpenH264. The OpenH264 binary is not in this app. uRun Live downloads it from Cisco (https://ciscobinary.openh264.org) when you agree to,
              checks it against a SHA-256 built into the app, and ffmpeg opens it through lib/libopenh264.so.8, a loader of uRun's (scripts/openh264-loader.c in the source below)
              that has the name of OpenH264's library and none of its code. Help > "OpenH264 Video Codec provided by Cisco Systems, Inc." turns it on and off.`,
};

function notice(platform, arch) {
	const encoder = encoderFor(platform);
	const linux = platform === "linux";
	return `FFmpeg in uRun Live
===================

uRun Live includes FFmpeg (https://ffmpeg.org), Copyright (c) the FFmpeg developers, under ${LICENSE}. The text is in LICENSE.txt.
This build has no GPL or non-free part: it has no libx264 and was not configured with --enable-gpl or --enable-nonfree.${linux ? "" : "\nIt has no OpenH264 either: its H.264 encoder is the operating system's."}

What it is:   FFmpeg ${FFMPEG_VERSION}, built from its release tarball for ${platform} ${arch} (the options are in scripts/stage-ffmpeg.mjs; \`ffmpeg -version\` prints them)
H.264:        ${H264_NOTES[platform]}

It is linked dynamically. The program is bin/ffmpeg${platform === "win32" ? ".exe" : ""} and it loads the FFmpeg libraries ${platform === "win32" ? "(the DLLs) beside it in bin/" : "in lib/"}. You may replace them with libraries built from the same or a modified FFmpeg source and run uRun Live with them.

Source code
-----------
FFmpeg ${FFMPEG_VERSION}:  ${SOURCE.url}  (SHA-256 ${SOURCE.sha256})
How it is configured and built: app/scripts/stage-ffmpeg.mjs in https://github.com/urun-sh/urun-live${linux ? "\nThe loader: app/scripts/openh264-loader.c in the same repository (MIT-licensed; it includes OpenH264's BSD-2-Clause API headers)." : ""}

Written offer: for three years from the date you received this app, uRun will send the complete corresponding source of the FFmpeg in it, and of any other LGPL component, to anyone who asks in an issue at https://github.com/urun-sh/urun-live/issues, for no more than the cost of sending it.
${linux ? `
OpenH264
========

${OPENH264_CREDIT}

The text below is Cisco's licence for its binary of OpenH264 (https://www.openh264.org/BINARY_LICENSE.txt), reproduced as it asks.

${fs.readFileSync(path.join(app, "scripts", "OPENH264-BINARY-LICENSE.txt"), "utf8")}` : ""}`;
}

/** Stages the LGPL ffmpeg for `platform`/`arch` (Node's names) into `dir`, replacing what is there. */
export async function stageFfmpeg(platform, arch, dir) {
	if (!encoderFor(platform) || !["arm64", "x64"].includes(arch)) throw new Error(`no ffmpeg build for ${platform}-${arch}`);
	if (platform !== process.platform || arch !== process.arch) throw new Error(`the ffmpeg is built on a machine of its own kind: this is ${process.platform}-${process.arch}, the target ${platform}-${arch}`);
	const work = path.join(cache, `build-${FFMPEG_VERSION}-${platform}-${arch}`);
	fs.mkdirSync(work, { recursive: true });
	const prefix = await build(platform, arch, work);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
	copyFile(path.join(prefix, "bin", ffmpegName(platform)), path.join(dir, "bin", ffmpegName(platform)));
	if (platform === "win32") {
		for (const name of fs.readdirSync(path.join(prefix, "bin"))) if (name.endsWith(".dll")) copyFile(path.join(prefix, "bin", name), path.join(dir, "bin", name));
	} else {
		stageSharedLibraries(path.join(prefix, "lib"), path.join(dir, "lib"));
		if (platform === "linux") copyFile(fs.readFileSync(path.join(work, "loader-library"), "utf8"), path.join(dir, "lib", "libopenh264.so.8"));
	}
	copyFile(path.join(prefix, "LICENSE.txt"), path.join(dir, "LICENSE.txt"));
	fs.writeFileSync(path.join(dir, "NOTICE.txt"), notice(platform, arch));
	verify(platform, dir);
}

/** What the staged program says about itself: not GPL, the operating system's H.264 encoder and no other, and the MJPEG decoder the call needs. */
function verify(platform, dir) {
	const ffmpeg = path.join(dir, "bin", ffmpegName(platform));
	const run = args => execFileSync(ffmpeg, ["-hide_banner", ...args], { encoding: "utf8" });
	const version = run(["-version"]);
	if (/--enable-(gpl|nonfree|libx264|libx265|libxvid)\b/.test(version)) throw new Error(`the staged ffmpeg is not LGPL: ${version.match(/configuration:.*/)?.[0]}`);
	const encoders = run(["-encoders"]);
	if (!encoders.includes(encoderFor(platform))) throw new Error(`the staged ffmpeg has no ${encoderFor(platform)} encoder`);
	if (/\blibx264\b/.test(encoders)) throw new Error("the staged ffmpeg has libx264");
	if (platform !== "linux" && /\blibopenh264\b/.test(encoders)) throw new Error("the staged ffmpeg has OpenH264 compiled in");
	if (!/\bmjpeg\b/.test(run(["-decoders"]))) throw new Error("the staged ffmpeg cannot decode MJPEG");
	if (platform === "linux" && !/\bx11grab\b/.test(run(["-devices"]))) throw new Error("the staged ffmpeg has no x11grab, the Linux screen share");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = path.join(app, "build", "ffmpeg");
	await stageFfmpeg(process.platform, process.arch, dir);
	console.log(`staged ffmpeg ${FFMPEG_VERSION} (LGPL) for ${process.platform}-${process.arch} in ${path.relative(app, dir)}`);
}
