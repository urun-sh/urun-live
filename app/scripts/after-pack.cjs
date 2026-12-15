// electron-builder afterPack hook: copies the staged urun-live extension (build/extension, see
// stage-extension.mjs) into the app's resources as urun-live/. extraResources cannot do it: it
// always drops a root node_modules. afterPack runs before signing, so the copy is sealed with the app.
const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
	const from = path.join(context.packager.projectDir, "build", "extension");
	if (!fs.existsSync(path.join(from, "src", "index.ts"))) throw new Error("build/extension is missing: run npm run stage:extension first");
	const to = path.join(context.packager.getResourcesDir(context.appOutDir), "urun-live");
	fs.rmSync(to, { recursive: true, force: true });
	fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
};
