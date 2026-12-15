// Bundles the main process (src/main.ts and what it imports) into dist/main.cjs.
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

await build({
	entryPoints: [path.join(root, "src", "main.ts")],
	outfile: path.join(root, "dist", "main.cjs"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	external: ["electron"],
	logLevel: "warning",
});
