#!/usr/bin/env node
/**
 * Move public/_next out of public/ so `next build` can run.
 *
 * Next.js refuses to build while a `_next` directory exists under `public/`. The previous version
 * of this script moved it to `public/.static-backup-<n>`, which still lives under `public/` — and the
 * backup contains `static/`, not `_next`, so the check passed the first time. But every run left
 * another backup behind, and old backups kept accumulating until a later build failed again with the
 * same `_next folder inside public` error.
 *
 * A failed build does not invalidate `.next`. It leaves the previous build in place, so `npm run build`
 * printed a green "Compiled successfully" tail in some runs and the app kept serving a stale build —
 * which is exactly how a fix can look like it was deployed while the old code is still answering.
 *
 * The stash now lives at the repository root, outside `public/`, and only one is kept.
 * `public/_next` is a build artifact: `npm run build:plesk` regenerates it for nginx.
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const publicDir = path.join(root, "public");
const source = path.join(publicDir, "_next");
const stashRoot = path.join(root, ".static-stash");

function pruneStashes() {
  if (!fs.existsSync(stashRoot)) return;
  for (const entry of fs.readdirSync(stashRoot)) {
    fs.rmSync(path.join(stashRoot, entry), { recursive: true, force: true });
  }
}

function main() {
  // Leftovers from older versions of this script lived inside public/; clear them so a stale
  // backup can never block a build again.
  for (const entry of fs.readdirSync(publicDir)) {
    if (entry.startsWith(".static-backup-")) fs.rmSync(path.join(publicDir, entry), { recursive: true, force: true });
  }

  pruneStashes();

  if (!fs.existsSync(source)) return;

  const target = path.join(stashRoot, `_next-${Date.now()}`);
  try {
    fs.mkdirSync(stashRoot, { recursive: true });
    fs.renameSync(source, target);
    console.log("Moved public/_next out of public/ so Next.js can build (restored by npm run build:plesk).");
  } catch (error) {
    console.error(`Could not move public/_next aside: ${error.message}`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { main };
