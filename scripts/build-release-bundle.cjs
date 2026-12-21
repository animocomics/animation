#!/usr/bin/env node
"use strict";

/**
 * Build the bundle an operator can deploy with one click and no commands.
 *
 * The constraint that shapes this file: the person deploying cannot open a shell. Plesk's Git
 * deployment copies files from a branch and runs nothing; File Manager extraction is a button. So
 * everything that would normally be `npm ci && npm run build` has to have already happened here,
 * and the result has to be two files small enough to upload.
 *
 * Output (both gzip, because the host has `tar` but no Node until the first one is unpacked):
 *
 *   vendor/nomreh-app.tar.gz     .next/ (standalone server, static assets served by the app itself),
 *                                public/ (including public/_next/static, for a document root that
 *                                points at public/), package.json, server.js
 *   (the Node 22 runtime is not duplicated here: scripts/plesk-runtime already carries it)
 *
 * `scripts/plesk-bootstrap.cjs` unpacks both on first run and then serves. Nothing is compiled on the
 * host, and no package is downloaded there either.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const VENDOR = path.join(ROOT, "vendor");
const APP_ARCHIVE = path.join(VENDOR, "nomreh-app.tar.gz");
const NODE_ARCHIVE = path.join(VENDOR, "node-runtime.tar.gz");
const NODE_SOURCE = path.join(ROOT, "scripts", "plesk-runtime", "node-v22.22.3-linux-x64-glibc-217.tar.xz");
const STANDALONE = path.join(ROOT, ".next", "standalone");

const INCLUDE = [
  ".next", // the whole build: standalone server + its node_modules + static assets
  "public", // the copy nginx serves; the app also serves it when nginx is not configured for it
  "package.json",
  "server.js",
  "scripts/next-server.cjs",
  "scripts/plesk-node22.cjs",
  "scripts/plesk-bootstrap.cjs",
  "scripts/plesk-gateway.cjs",
  "scripts/plesk-repair.cjs",
  "scripts/plesk-diagnose.cjs",
  "scripts/plesk-runtime",
  "next.config.ts",
  "app",
  "lib",
  "components",
];

/**
 * The build is legitimate only if it can actually run: the standalone server and the native canvas
 * binary are the two things that failed on this bundle before, and neither failure is visible until
 * the host tries to start.
 */
/**
 * Refuse to ship a build older than its own source.
 *
 * This bit for real: the operator's login answered 401 for all three accounts because the prebuilt
 * payload predated the change that created them. A bundle is the one artifact nobody can inspect
 * after the fact, so the check belongs in the build rather than in a habit.
 */
function syncNginxStatic() {
  const nginxStatic = path.join(ROOT, "public", "_next", "static");
  fs.rmSync(nginxStatic, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(nginxStatic), { recursive: true });
  execFileSync("cp", ["-r", path.join(ROOT, ".next", "static"), nginxStatic], { stdio: "inherit" });
  return nginxStatic;
}

function verifyFreshness() {
  const buildId = path.join(ROOT, ".next", "BUILD_ID");
  if (!fs.existsSync(buildId)) throw new Error("no .next/BUILD_ID; run npm run build:source first (npm run build is a no-op for Plesk)");
  const built = fs.statSync(buildId).mtimeMs;
  const roots = ["app", "lib", "components", "instrumentation.ts", "next.config.ts", "next.config.mjs", "package.json", "server.js", "scripts/next-server.cjs"];
  const newer = [];
  const walk = (target) => {
    if (!fs.existsSync(target)) return;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) {
        if (name === "node_modules" || name === ".next") continue;
        walk(path.join(target, name));
      }
      return;
    }
    if (stat.mtimeMs > built + 1000) newer.push(path.relative(ROOT, target));
  };
  roots.forEach(walk);
  if (newer.length) {
    throw new Error(
      `the build is older than ${newer.length} source file(s), starting with ${newer.slice(0, 3).join(", ")}.\n`
      + "Run npm run build:source again: the payload must contain the code that is about to be committed.",
    );
  }
}

function verifyBuild() {
  const required = [
    path.join(STANDALONE, "server.js"),
    path.join(STANDALONE, "node_modules", "@napi-rs", "canvas-linux-x64-gnu", "skia.linux-x64-gnu.node"),
    /*
     * PDF.js resolves its worker, Unicode CMaps, standard fonts, and image-codec WASM by computed
     * paths for the PDF text reader. ClawPDF is externalized too, and its PDFium WASM must sit next
     * to its ESM loader. `standalone-assets.cjs` copies both sets and proves text decoding plus a
     * nonblank PDFium render; these paths are a second lock on the same door.
     */
    path.join(STANDALONE, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.worker.mjs"),
    path.join(STANDALONE, "node_modules", "pdfjs-dist", "cmaps", "Adobe-GB1-UCS2.bcmap"),
    path.join(STANDALONE, "node_modules", "pdfjs-dist", "standard_fonts", "LiberationSans-Regular.ttf"),
    path.join(STANDALONE, "node_modules", "pdfjs-dist", "wasm", "jbig2.wasm"),
    path.join(STANDALONE, "node_modules", "pdfjs-dist", "wasm", "openjpeg.wasm"),
    path.join(STANDALONE, "node_modules", "clawpdf", "package.json"),
    path.join(STANDALONE, "node_modules", "clawpdf", "dist", "index.js"),
    path.join(STANDALONE, "node_modules", "clawpdf", "dist", "engine.js"),
    path.join(STANDALONE, "node_modules", "clawpdf", "dist", "vendor", "pdfium.esm.js"),
    path.join(STANDALONE, "node_modules", "clawpdf", "dist", "vendor", "pdfium.esm.wasm"),
    path.join(STANDALONE, "node_modules", "clawpdf", "LICENSE"),
    path.join(STANDALONE, "node_modules", "clawpdf", "THIRD_PARTY_NOTICES.md"),
    // sharp is optional at runtime (Next's image optimiser only), and this machine installed with
    // --omit=optional, so it is not a reliable requirement. Its absence is reported, not fatal.

    path.join(ROOT, ".next", "BUILD_ID"),
  ];
  for (const file of required) {
    if (!fs.existsSync(file)) throw new Error(`the build is missing ${path.relative(ROOT, file)}; run npm run build:source first`);
  }
  const sharp = path.join(STANDALONE, "node_modules", "@img", "sharp-linux-x64", "lib", "sharp-linux-x64-0.35.5.node");
  if (!fs.existsSync(sharp)) console.warn("  note: sharp is not in this build; Next's image optimiser will be unavailable (the app does not use it).");
  // Next writes static assets next to the standalone tree; the app serves them from .next/static.
  if (!fs.existsSync(path.join(ROOT, ".next", "static"))) throw new Error("the build has no .next/static");
}

function packApp() {
  const staging = path.join(ROOT, ".nomreh-bundle-stage");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });

  /*
   * Static assets are copied into the standalone tree before packing.
   *
   * This is the difference between "the server starts" and "the site looks like a site". Next's
   * standalone output deliberately omits .next/static and public/ — the documentation assumes a CDN
   * or nginx serves them. This deployment has neither configured by this bundle, so they travel
   * inside the tree the standalone server already expects.
   */
  // This script may follow `build:assets`, which already copied both trees. Remove the old
  // destinations before copying so `cp -r source existing-dir` cannot create static/static or
  // public/public on repeated builds (those duplicate files ship in both the Plesk archive and APK).
  fs.rmSync(path.join(STANDALONE, ".next", "static"), { recursive: true, force: true });
  execFileSync("cp", ["-r", path.join(ROOT, ".next", "static"), path.join(STANDALONE, ".next", "static")], { stdio: "inherit" });
  fs.rmSync(path.join(STANDALONE, "public"), { recursive: true, force: true });
  execFileSync("cp", ["-r", path.join(ROOT, "public"), path.join(STANDALONE, "public")], { stdio: "inherit" });

  /*
   * public/_next/static — the nginx copy, restored.
   *
   * This bundle used to ship public/ with only the two source files in it, so a document root
   * pointing at public/ (which is how the earlier direct-zip guide ran, and how the operator's host
   * was configured) lost every stylesheet and script. The build:plesk path has always produced this
   * copy through syncPublicStatic; the prebuilt path never did, and nothing said so.
   *
   * Both copies are real and neither replaces the other:
   *   .next/static          the application serves it, and will not boot without it
   *   public/_next/static   nginx serves it straight from disk when the document root is public/
   */


  for (const entry of INCLUDE) {
    const absolute = path.join(ROOT, entry);
    if (!fs.existsSync(absolute)) continue;
    const target = path.join(staging, entry);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    execFileSync("cp", ["-r", absolute, target], { stdio: "inherit" });
  }
  const standaloneCopy = path.join(staging, ".next", "standalone");
  if (fs.existsSync(standaloneCopy)) require("./standalone-assets.cjs").sanitizeStandaloneData(standaloneCopy);
  // A second copy of source trees inside the bundle would double its size and never be read: the
  // standalone server carries its own compiled route handlers.
  for (const entry of ["app", "lib", "components", "next.config.ts"]) {
    fs.rmSync(path.join(staging, entry), { recursive: true, force: true });
  }
  // Compiler and development caches are never read by the deployed server. Next 16 writes a
  // separate `.next/dev` tree (including a potentially 100+ MB Turbopack cache), so remove it as
  // well as the production compiler cache before packing.
  fs.rmSync(path.join(staging, ".next", "cache"), { recursive: true, force: true });
  fs.rmSync(path.join(staging, ".next", "dev"), { recursive: true, force: true });
  fs.rmSync(path.join(staging, ".next", "trace"), { force: true });

  fs.mkdirSync(VENDOR, { recursive: true });
  execFileSync("tar", ["-czf", APP_ARCHIVE, "-C", staging, "."], { stdio: "inherit" });
  fs.rmSync(staging, { recursive: true, force: true });
  return fs.statSync(APP_ARCHIVE).size;
}

/*
 * There is deliberately no runtime-packing step.
 *
 * `scripts/plesk-runtime/node-v22.22.3-linux-x64-glibc-217.tar.xz` is already in the repository (30 MB,
 * sha256 verified by the installer), and `scripts/plesk-bootstrap.cjs` unpacks it with `tar -xJf`
 * into exactly the layout `prepare:plesk` creates. Re-compressing it to gzip added 26 MB to every
 * upload and bought nothing: the one thing xz costs is a host without xz, and the bootstrap says so
 * in a sentence instead of failing silently.
 */

function main() {
  verifyFreshness();
  verifyBuild();
  const nginxCopy = syncNginxStatic();
  if (!fs.readdirSync(nginxCopy).length) throw new Error("public/_next/static was not produced; a public/ document root would serve an unstyled site");
  console.log("Packing the prebuilt application…");
  const appSize = packApp();
  console.log(`  vendor/nomreh-app.tar.gz      ${(appSize / 1048576).toFixed(1)} MB`);
  /*
   * Stamp the payload with the source it was packed from.
   *
   * Plesk deploys by copying files and runs no command, so a commit is not a deployment: without this
   * stamp the host has no way to tell that the source it just received is newer than the build it is
   * still serving, and `scripts/plesk-bootstrap.cjs` will happily keep the old application. The stamp
   * turns that silent gap into one sentence in the log.
   */
  const stamped = require("./payload-manifest.cjs").writeManifest(ROOT);
  console.log(`  vendor/nomreh-app.json        source ${stamped.sourceDigest.slice(0, 12)}… build ${stamped.buildId}`);
  console.log("");
  console.log("Deployable as-is: the host unpacks both on first run and serves. No build, no npm install.");
}

main();
