// Builds the standalone call page (standalone/main.tsx) into dist/: call.js and call.css, which
// `/urun-live page` serves. dist/ is committed, so an install from git needs no build;
// `npm run build` again after changing the page, and `npm run build:check` fails while dist/ is stale.
// The running page says which sources it was built from in `window.URUN_LIVE_PAGE`.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "dist");
const check = process.argv.includes("--check");

const sources = createHash("sha256");
const files = [path.join(here, "package-lock.json")];
for (const dir of ["src", "standalone"]) {
  for (const entry of await readdir(path.join(here, dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.push(path.join(entry.parentPath, entry.name));
  }
}
for (const file of files.sort()) sources.update(`${path.relative(here, file).replaceAll(path.sep, "/")}\0`).update(await readFile(file));
const stamp = sources.digest("hex").slice(0, 16);

const result = await build({
  entryPoints: { call: path.join(here, "standalone/main.tsx") },
  bundle: true,
  format: "esm",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  banner: { js: `globalThis.URUN_LIVE_PAGE="${stamp}";` },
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
