#!/usr/bin/env node
"use strict";

/*
 * Which source produced the application this host is serving?
 *
 * Plesk's Git deployment copies files and runs nothing. The application it serves comes from
 * `vendor/nomreh-app.tar.gz`, unpacked once into `../nomreh-data`. Those two facts combine into a trap
 * that has already cost this project a day of debugging: a commit changes `lib/`, the operator deploys
 * from Git, the panel says the deployment succeeded — and the host keeps serving the *previous* build,
 * because the payload in the repository was packed from older code. Nothing in the UI distinguishes
 * "deployed and running" from "deployed and silently ignored".
 *
 * The fix is to make the question answerable: stamp the payload with a digest of the source it was
 * packed from, keep that stamp in the repository (it is 200 bytes), and have the bootstrap compare it
 * with the source it now has on disk. A mismatch is printed once, in plain words, with both ways out.
 *
 * The digest must be computed identically by the packer and by the host, so it lives here and nowhere
 * else. Only real source is included: no `node_modules`, no `.next`, no `vendor`, no `.git`, no data.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/** Source trees and files that make a build different from another build. */
const SOURCE_ROOTS = ["app", "lib", "components", "instrumentation.ts", "next.config.mjs", "package.json", "server.js", "scripts"];
/** Inside `scripts`, prepackaged artifacts and the runtime are not source: they are inputs that never
 * change between builds of the same commit, and hashing 31 MB of Node runtime on every start is waste. */
const SKIP_FILES = new Set(["plesk-runtime/node-v22.22.3-linux-x64-glibc-217.tar.xz"]);
const SKIP_DIRECTORIES = new Set(["node_modules", ".next", ".git", "vendor", "__pycache__"]);

/** Stable, order-independent digest over the source files of a checkout. */
function sourceDigest(root) {
  const records = [];
  const walk = (absolute, relative) => {
    let stat;
    try { stat = fs.statSync(absolute); } catch { return; }
    if (stat.isDirectory()) {
      if (SKIP_DIRECTORIES.has(path.basename(absolute))) return;
      let names = [];
      try { names = fs.readdirSync(absolute).sort(); } catch { return; }
      for (const name of names) walk(path.join(absolute, name), relative ? `${relative}/${name}` : name);
      return;
    }
    if (!relative || SKIP_FILES.has(relative)) return;
    // The payload and its own manifest describe a build; they are not source.
    if (relative.startsWith("vendor/") || relative === "vendor") return;
    let content;
    try { content = fs.readFileSync(absolute); } catch { return; }
    records.push(`${relative} ${crypto.createHash("sha256").update(content).digest("hex")}`);
  };
  for (const entry of SOURCE_ROOTS) {
    const absolute = path.join(root, entry);
    if (fs.existsSync(absolute)) walk(absolute, entry);
  }
  return crypto.createHash("sha256").update(records.join("\n")).digest("hex");
}

/** Where the stamp lives in the deployment, next to the payload it describes. */
function manifestPath(root) {
  return path.join(root, "vendor", "nomreh-app.json");
}

function readManifest(root) {
  try {
    const value = JSON.parse(fs.readFileSync(manifestPath(root), "utf8"));
    if (value && typeof value.sourceDigest === "string" && value.sourceDigest.length === 64) return value;
  } catch { /* absent or unreadable: treated as "unknown", never as a match */ }
  return undefined;
}

/**
 * Writes the stamp. `buildId` comes from the build that was packed, so the two facts an operator needs
 * — which source, which build — are in one file.
 */
function writeManifest(root) {
  let buildId = "";
  try { buildId = fs.readFileSync(path.join(root, ".next", "BUILD_ID"), "utf8").trim(); } catch { /* no build */ }
  const value = { sourceDigest: sourceDigest(root), buildId, packedAt: new Date().toISOString() };
  fs.mkdirSync(path.join(root, "vendor"), { recursive: true });
  fs.writeFileSync(manifestPath(root), `${JSON.stringify(value, null, 2)}\n`);
  return value;
}

module.exports = { sourceDigest, manifestPath, readManifest, writeManifest, SOURCE_ROOTS };
