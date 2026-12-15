// Bundles the main process (src/main.ts and what it imports) into dist/main.cjs, and the preloads
// next to it; copies the bar's page (src/bar.html).
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

await build({
	entryPoints: { main: path.join(root, "src", "main.ts"), preload: path.join(root, "src", "preload.ts"), "bar-preload": path.join(root, "src", "bar-preload.ts") },
	outdir: dist,
	outExtension: { ".js": ".cjs" },
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	// uiohook-napi is a native module: it ships in the app's node_modules with its prebuilt binaries.
	external: ["electron", "uiohook-napi"],
	logLevel: "warning",
});
fs.copyFileSync(path.join(root, "src", "bar.html"), path.join(dist, "bar.html"));
