// Copies the urun-live extension (this repo's src/, page/dist and video/) into build/extension with
// its production dependencies, for electron-builder to ship as Resources/urun-live. The app runs
// omp with `-e <that>/src/index.ts`, so the page and the extension always come from one commit.
//
// URUN_LIVE_EXTENSION_DIR ships another build of the extension instead: a folder with src/index.ts
// and its dependencies installed, copied as it is beside this repo's call page. Its app.json, if
// any, says what it asks of the app (src/extension-needs.ts).
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.join(app, "..");
const out = path.join(app, "build", "extension");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const prepared = process.env.URUN_LIVE_EXTENSION_DIR?.trim();

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
if (prepared) fs.cpSync(prepared, out, { recursive: true, verbatimSymlinks: true });
for (const entry of prepared ? ["page/dist"] : ["src", "app/urun-models", "page/dist", "video", "package.json", "LICENSE"]) {
	fs.cpSync(path.join(repo, entry), path.join(out, entry), {
		recursive: true,
		filter: source => path.basename(source) !== "node_modules",
	});
}
if (!prepared) {
	const run = (args, cwd) => execFileSync(npm, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
	// Peer dependencies are the host's (omp) or the page's (already bundled into page/dist).
	run(["install", "--omit=dev", "--omit=peer", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], out);
	run(["ci", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], path.join(out, "video"));
}
console.log(`staged ${prepared ?? "the urun-live extension"} in ${path.relative(app, out)}`);
