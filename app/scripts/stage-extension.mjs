// Copies the urun-live extension (this repo's src/, page/dist and video/) into build/extension with
// its production dependencies, for electron-builder to ship as Resources/urun-live. The app runs
// omp with `-e <that>/src/index.ts`, so the page and the extension always come from one commit.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.join(app, "..");
const out = path.join(app, "build", "extension");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const entry of ["src", "page/dist", "video", "package.json", "LICENSE"]) {
	fs.cpSync(path.join(repo, entry), path.join(out, entry), {
		recursive: true,
		filter: source => path.basename(source) !== "node_modules",
	});
}
const run = (args, cwd) => execFileSync(npm, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
// Peer dependencies are the host's (omp) or the page's (already bundled into page/dist).
run(["install", "--omit=dev", "--omit=peer", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], out);
run(["ci", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], path.join(out, "video"));
console.log(`staged the urun-live extension in ${path.relative(app, out)}`);
