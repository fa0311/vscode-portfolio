#!/usr/bin/env node
/**
 * Stages the static deploy payload into dist-site/ — exactly the files a
 * static host (GitHub Pages, etc.) needs, nothing else.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";

const root = new URL("../", import.meta.url);
const site = new URL("dist-site/", root);

await rm(site, { recursive: true, force: true });
await mkdir(site, { recursive: true });

const targets: readonly string[] = [
  "index.html",
  "assets",
  "vscode-dist",
  "extensions/portfolio/package.json",
  "extensions/portfolio/package.nls.json",
  "extensions/portfolio/dist",
];

for (const target of targets) {
  await cp(new URL(target, root), new URL(target, site), { recursive: true });
}

// The bootstrap keeps its file name across deploys, so a CDN or browser cache
// would pair a fresh index.html with a stale bundle. A content hash in the URL
// makes every changed bundle a new cache entry.
const bootstrap = "./assets/main.js";
const indexFile = new URL("index.html", site);
const indexHtml = await readFile(indexFile, "utf8");
if (!indexHtml.includes(`src="${bootstrap}"`)) {
  throw new Error(`index.html no longer loads ${bootstrap}; update scripts/stage.ts`);
}
const digest = createHash("sha256")
  .update(await readFile(new URL(bootstrap, site)))
  .digest("hex")
  .slice(0, 12);
await writeFile(
  indexFile,
  indexHtml.replace(`src="${bootstrap}"`, `src="${bootstrap}?v=${digest}"`),
);

// Apache hosts behind a CDN: without this the CDN keeps serving the previous
// VS Code build for hours after a deploy, mixed with files from the new one.
// `no-cache` still allows cheap 304 revalidation. index.html sits
// in the web root, which may be shared with other sites, so it gets no
// .htaccess; it is not cached by default anyway. Other hosts ignore the file.
const revalidate = `<IfModule mod_headers.c>
  Header set Cache-Control "no-cache"
</IfModule>
`;
for (const dir of ["assets", "extensions", "vscode-dist"]) {
  await writeFile(new URL(`${dir}/.htaccess`, site), revalidate);
}

console.log(styleText("green", `Staged ${targets.length} entries into ${fileURLToPath(site)}`));
