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

/** At least the root package.json's @oh-my-pi/pi-coding-agent, which the extension is typed against. */
export const OMP_VERSION = "19.8.11";
/** From the release's SHA256SUMS.txt. */
const SHA256 = {
	"omp-darwin-arm64": "f45be173800c2532ede4e2a087c231743b40756c1541b226c3621aac34f8a649",
	"omp-darwin-x64": "da6f2afbcc654a9e5a1452d375295122110245aa344beddf1f6288ed403cc988",
	"omp-linux-arm64": "43be50d7614ed50e2cd9f8f8056d26980ec02d0e6836a4aadcf23fa6d7d7b03f",
	"omp-linux-x64": "9cd33b371410ebbffb362b85fe7243161371a7c3810ce663a2216bc57e8e1936",
	"omp-windows-x64.exe": "a481c6a1e3268cee13edb900357d2ee79ae7d984306589b7b0cb09030bba5e2a",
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
