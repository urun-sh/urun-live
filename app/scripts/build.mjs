// Bundles the main process (src/main.ts and what it imports) into dist/main.cjs, and the preloads
// next to it; bundles the overlay's page script (src/overlay-view.ts) and copies the bar's and the
// overlay's pages (src/bar.html, src/overlay.html).
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

const src = name => path.join(root, "src", name);

await build({
	entryPoints: { main: src("main.ts"), preload: src("preload.ts"), "bar-preload": src("bar-preload.ts"), "overlay-preload": src("overlay-preload.ts") },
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
await build({
	entryPoints: { "overlay-view": src("overlay-view.ts") },
	outdir: dist,
	bundle: true,
	platform: "browser",
	format: "iife",
	target: "chrome130",
	logLevel: "warning",
});
for (const page of ["bar.html", "overlay.html"]) fs.copyFileSync(src(page), path.join(dist, page));
