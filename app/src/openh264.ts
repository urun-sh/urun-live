/**
 * Cisco's OpenH264 binary, the H.264 encoder of the app's ffmpeg on Linux.
 *
 * Cisco pays the H.264 patent licence for the binary it publishes, on conditions
 * (https://www.openh264.org/BINARY_LICENSE.txt): the binary is downloaded to the user's device by the
 * app, not shipped inside it; the user can turn it on and off, in a place that shows the line below;
 * the licence text is in the app's notices. The app's ffmpeg (scripts/openh264-loader.c) opens it from
 * the path in `URUN_OPENH264_LIBRARY`: a link that exists only while it is downloaded, verified and
 * turned on, so switching it takes effect for the next encode, with no restart.
 *
 * Plain Node (and `seek-bzip` for the .bz2 Cisco serves), so it runs under `node --test`.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
// @ts-expect-error seek-bzip ships no types
import Bunzip from "seek-bzip";

export const OPENH264_VERSION = "2.6.0";
export const OPENH264_BASE_URL = "https://ciscobinary.openh264.org/";
/** What Cisco requires wherever the user controls the binary. */
export const OPENH264_CREDIT = "OpenH264 Video Codec provided by Cisco Systems, Inc.";
/** The name the app's ffmpeg is linked to; the link in the OpenH264 folder has it. */
export const OPENH264_LINK = "libopenh264.so.8";

interface Build {
	/** What Cisco serves. */
	file: string;
	/** SHA-256 of that .bz2, and of the library inside it. */
	archiveSha256: string;
	sha256: string;
}

/** Cisco's Linux binaries, by Node's `process.arch`. */
export const OPENH264_BUILDS: Readonly<Record<string, Build>> = {
	x64: {
		file: `libopenh264-${OPENH264_VERSION}-linux64.8.so.bz2`,
		archiveSha256: "27ab53323c110b76214c1c72222f459d17febbcd1e252136cadc292b0308d75b",
		sha256: "2f0cde7c6a6abcf5cae76942894ea42897fa677bce4ed6c91a24dd1b041d5f04",
	},
	arm64: {
		file: `libopenh264-${OPENH264_VERSION}-linux-arm64.8.so.bz2`,
		archiveSha256: "a78aea7970150f46bcd3bb7994c9e6dd90bd7a9ea785920f5a73f6964e3fcda7",
		sha256: "12e7b33623667cdab0e575170c147b1b36eadb77d0d2aa7ceb5afd3e58902140",
	},
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

type Builds = Readonly<Record<string, Build>>;

function buildFor(arch: string, builds: Builds): Build {
	const build = builds[arch];
	if (!build) throw new Error(`Cisco publishes no OpenH264 binary for ${arch}`);
	return build;
}

/** Where the verified library lives: `dir/<name Cisco gave it, without .bz2>`. */
const libraryFile = (dir: string, arch: string, builds: Builds): string => path.join(dir, buildFor(arch, builds).file.replace(/\.bz2$/, ""));

/** The link the app's ffmpeg opens (`URUN_OPENH264_LIBRARY`); it need not exist. */
export const linkPath = (dir: string): string => path.join(dir, OPENH264_LINK);

/** True when the library in `dir` is the pinned binary, byte for byte. */
export function isInstalled(dir: string, arch: string, builds: Builds = OPENH264_BUILDS): boolean {
	try {
		return sha256(fs.readFileSync(libraryFile(dir, arch, builds))) === buildFor(arch, builds).sha256;
	} catch {
		return false;
	}
}

export type Fetch = (url: string) => Promise<Uint8Array>;

const download: Fetch = async url => {
	const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
	return new Uint8Array(await response.arrayBuffer());
};

/** Downloads Cisco's binary into `dir` unless the verified one is there; throws, leaving no file, when what arrives is not the pinned one. */
export async function install(dir: string, arch: string, get: Fetch = download, builds: Builds = OPENH264_BUILDS): Promise<void> {
	if (isInstalled(dir, arch, builds)) return;
	const build = buildFor(arch, builds);
	const archive = await get(OPENH264_BASE_URL + build.file);
	if (sha256(archive) !== build.archiveSha256) throw new Error(`${build.file} is not the file the app expects (SHA-256 differs)`);
	const library: Uint8Array = Bunzip.decode(Buffer.from(archive));
	if (sha256(library) !== build.sha256) throw new Error(`${build.file} does not unpack to the library the app expects (SHA-256 differs)`);
	fs.mkdirSync(dir, { recursive: true });
	const target = libraryFile(dir, arch, builds);
	const partial = `${target}.${process.pid}.part`;
	fs.writeFileSync(partial, library, { mode: 0o755 });
	fs.renameSync(partial, target);
}

/** Points the link at the verified library (on), or removes it (off). Throws on "on" without a verified library. */
export function setEnabled(dir: string, arch: string, on: boolean, builds: Builds = OPENH264_BUILDS): void {
	const link = linkPath(dir);
	fs.rmSync(link, { force: true });
	if (!on) return;
	if (!isInstalled(dir, arch, builds)) throw new Error("OpenH264 is not downloaded");
	fs.symlinkSync(path.basename(libraryFile(dir, arch, builds)), link);
}
