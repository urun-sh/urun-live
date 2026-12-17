#!/usr/bin/env node
// The omp the app ships: a pinned release of oh-my-pi's single-file binary, checked against the
// SHA-256 pinned here. after-pack.cjs puts it in the app's resources as omp/omp (omp/omp.exe on
// Windows), where src/main.ts starts it; electron-builder signs it with the rest of the bundle.
//
// `node scripts/stage-omp.mjs` stages this machine's binary in build/omp, for `npm start`.
// Downloads are cached in build/omp-cache/<version>.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

/** Matches the extension's @oh-my-pi/pi-coding-agent in the root package.json. */
export const OMP_VERSION = "19.6.1";
/** From the release's SHA256SUMS.txt. */
const SHA256 = {
	"omp-darwin-arm64": "3c29857a594fd5ebbc56520ca95e6d3ee6f2265733b3d557706e7f19e047a190",
	"omp-darwin-x64": "208a6abe1962e86157afaf136c40056ae4053bbe8b7231c316eee1552c3c6f3e",
	"omp-linux-arm64": "c0c5c4c24bbfb9134e600f4514e52ed91bd5e86d2f45cb225aeac5272dc544a7",
	"omp-linux-x64": "ce184ced5af38482d20be7ae5dabe8080ef175e30c1befe7cd6667887bd255a3",
	"omp-windows-x64.exe": "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107",
	LICENSE: "16c45f9d667442781f03fa198914cc39abcaa48ec5ed8f644643e554ca2fbf63",
};

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The binary's name inside the app: what src/main.ts looks for. */
export const ompName = platform => (platform === "win32" ? "omp.exe" : "omp");

async function fetchVerified(asset) {
	const expected = SHA256[asset];
	if (!expected) throw new Error(`no pinned omp ${OMP_VERSION} build ${asset}`);
	const file = path.join(app, "build", "omp-cache", OMP_VERSION, asset);
	const sha256 = async source => {
		const hash = createHash("sha256");
		await pipeline(source, hash);
		return hash.digest("hex");
	};
	if (fs.existsSync(file) && (await sha256(fs.createReadStream(file))) === expected) return file;

	const url = `https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/${asset}`;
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

/** Copies the pinned omp for `platform`/`arch` (Node's names) and its license into `dir`. */
export async function stageOmp(platform, arch, dir) {
	const os = { darwin: "darwin", linux: "linux", win32: "windows" }[platform];
	const binary = await fetchVerified(`omp-${os}-${arch}${platform === "win32" ? ".exe" : ""}`);
	const license = await fetchVerified("LICENSE");
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	fs.copyFileSync(binary, path.join(dir, ompName(platform)));
	fs.chmodSync(path.join(dir, ompName(platform)), 0o755);
	fs.copyFileSync(license, path.join(dir, "LICENSE"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = path.join(app, "build", "omp");
	await stageOmp(process.platform, process.arch, dir);
	console.log(`staged omp ${OMP_VERSION} for ${process.platform}-${process.arch} in ${path.relative(app, dir)}`);
}
