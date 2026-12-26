// electron-builder afterPack hook: copies the staged urun-live extension (build/extension, see
// stage-extension.mjs) into the app's resources as urun-live/, the pinned omp for the target
// platform and arch (see stage-omp.mjs) as omp/, the pinned ffmpeg (stage-ffmpeg.mjs) as ffmpeg/, and
// the app's own omp extension (urun-models/) as urun-models/, and node-shim.sh. extraResources cannot
// do the first: it always drops a root node_modules. afterPack runs before signing, so all are sealed with the app.
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

/** electron-builder's Arch enum (builder-util) to Node's names, for the archs omp is built for. */
const ARCH = { 1: "x64", 3: "arm64" };

exports.default = async function afterPack(context) {
	const resources = context.packager.getResourcesDir(context.appOutDir);
	const from = path.join(context.packager.projectDir, "build", "extension");
	if (!fs.existsSync(path.join(from, "src", "index.ts"))) throw new Error("build/extension is missing: run npm run stage:extension first");
	const to = path.join(resources, "urun-live");
	fs.rmSync(to, { recursive: true, force: true });
	fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });

	const arch = ARCH[context.arch];
	if (!arch) throw new Error(`no omp or ffmpeg build for arch ${context.arch} (electron-builder Arch enum)`);
	const { stageOmp } = await import(pathToFileURL(path.join(__dirname, "stage-omp.mjs")).href);
	await stageOmp(context.electronPlatformName, arch, path.join(resources, "omp"));
	const { stageFfmpeg } = await import(pathToFileURL(path.join(__dirname, "stage-ffmpeg.mjs")).href);
	await stageFfmpeg(context.electronPlatformName, arch, path.join(resources, "ffmpeg"));
	fs.cpSync(path.join(context.packager.projectDir, "urun-models"), path.join(resources, "urun-models"), { recursive: true });
	fs.copyFileSync(path.join(__dirname, "node-shim.sh"), path.join(resources, "node-shim.sh"));
};
