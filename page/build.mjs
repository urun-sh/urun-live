// Builds the standalone call page (standalone/main.tsx) into dist/: call.js and call.css, which
// `/urun-live page` serves. dist/ is committed, so an install from git needs no build;
// `npm run build` again after changing the page, and `npm run build:check` fails while dist/ is stale.
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "dist");
const check = process.argv.includes("--check");

const result = await build({
  entryPoints: { call: path.join(here, "standalone/main.tsx") },
  bundle: true,
  format: "esm",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  legalComments: "linked",
  outdir: dist,
  write: !check,
  logLevel: "warning",
});

if (check) {
  const stale = [];
  for (const file of result.outputFiles) {
    const committed = await readFile(file.path).catch(() => null);
    if (!committed || !committed.equals(Buffer.from(file.contents))) stale.push(path.relative(here, file.path));
  }
  if (stale.length) {
    console.error(`stale: ${stale.join(", ")}; run npm run build`);
    process.exit(1);
  }
}
