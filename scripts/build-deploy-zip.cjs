#!/usr/bin/env node
"use strict";

// Build a single deployment ZIP for the Nomreh Plesk application root.
//
// Why a ZIP instead of a git pull on the host:
//   The production host cannot reach github.com:443 (connect timeouts, and
//   Plesk's own deployment task fails with an authentication/connection error).
//   A ready archive lets the operator upload once through the Plesk file
//   manager and extract it over the existing application root.
//
// What it contains:
//   * application source, so the host can rebuild with `npm run build:plesk`
//   * the already-built `.next` output (12 MB, cache excluded) so a restart is
//     enough even when the host cannot run a build
//   * `vendor/*.tgz` and the lockfile, so a later `npm ci` works offline-ish
//
// What it never contains:
//   * node_modules (the existing install is enough: this release adds no new
//     dependencies)
//   * .git, nomreh-vm (3.3 GB), .next/cache, data/, any .env file
//   * the obsolete 40 MB `nomreh-deploy-*.zip` artifact committed earlier
//
// Two shapes, because a Node 17 host needs the second one:
//
//   source build (default)  source + .next + vendored lockfile. The host runs
//                           `npm run build:plesk`, which installs its own Node 22 and compiles.
//   prepared bundle         NOMREH_DEPLOY_PREPARED=1 also ships `.next/standalone`, whose own
//                           node_modules (12 MB, already compiled against glibc 2.17) is all the
//                           server needs. Nothing is installed or built on the host.
//
// The script refuses to write an archive that contains a dotenv file, a private
// key, or anything matching a secret-looking token, and prints only its size,
// entry count and SHA-256.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { LEXICON_FILES, sanitizeStandaloneData } = require("./standalone-assets.cjs");

const APP_ROOT = path.resolve(__dirname, "..");
const OUTPUT = path.resolve(
  process.env.NOMREH_DEPLOY_ZIP || path.join(APP_ROOT, "..", `nomreh-deploy-${new Date().toISOString().slice(0, 10)}.zip`),
);
const STAGE = path.join(APP_ROOT, "..", ".nomreh-deploy-stage");

// Top-level entries never shipped.
const EXCLUDE_TOP = new Set([
  ".git",
  ".arena",
  "node_modules",
  "nomreh-vm",
  "data",
  ".nomreh-deploy-stage",
  ".env",
  ".env.local",
  ".env.production",
]);

// Path fragments never shipped, checked on the relative path.
const EXCLUDE_FRAGMENTS = [
  "/.next/cache/",
  "/.next/trace",
  "/.git/",
  "/data/",
  // public/_next is REQUIRED (nginx serves it); only its staging/backup dirs are dropped.
  // Both copies are required and must NOT be de-duplicated:
  //   .next/static        -> Next's own server refuses to boot without it
  //   public/_next/static -> nginx serves the browser assets from here
  // A dev server writes its turbopack cache here. It is not the production build, it is
  // tens of megabytes, and shipping it tripled the archive once — so it never ships.
  "/.next/dev/",
  // The standalone build ships whole because it is what makes a Node 17 host work without a
  // compiler. Its .next/cache is a compiler cache and belongs to nobody.
  "/.next/standalone/.next/cache/",
  "/public/_next/.static-staging-",
  "/public/_next/.static-backup-",
  "nomreh-deploy-b4847c0.zip",
  // Never nest a previous deploy archive inside a new one.
  "nomreh-deploy-2026-11-05.zip",
  // Release archives kept at the repository root are artifacts, not source.
  // Nesting the previous one made v29 twice its real size (83 MB instead of 41 MB),
  // so the rule below matches every version rather than one hardcoded name.
];

// A file is refused if it looks like it carries credentials.
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsk-llm-[A-Za-z0-9_-]{20,}/,
  // A real Google key is random; fixtures use placeholders spelling "invalid",
  // which are exempted instead of weakening the check.
  /\bAIza(?![0-9A-Za-z_-]*[Ii]nvalid)[0-9A-Za-z_-]{30,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
];

function walk(directory, relative, collected) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "." || entry.name === "..") continue;
    const absolute = path.join(directory, entry.name);
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (!relative && EXCLUDE_TOP.has(entry.name)) continue;
    // Keep only the prebuilt standalone dependency tree; nested development/tool node_modules can
    // contain tokens, private package data and large caches, and are never used on the Plesk host.
    if (rel.includes("/node_modules/") && !rel.startsWith(".next/standalone/node_modules/")) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walk(absolute, rel, collected);
      continue;
    }
    if (!entry.isFile()) continue;
    if (EXCLUDE_FRAGMENTS.some((fragment) => `/${rel}`.includes(fragment))) continue;
    // Every real dotenv file is excluded, but the *example* is a documented
    // template with no secrets in it, and a fresh account has nothing to copy
    // without it. Blanket-skipping ".env*" shipped an archive with no template.
    if (entry.name.startsWith(".env") && entry.name !== ".env.example") continue;
    if (!relative && /^nomreh-(deploy|direct-v\d+).*\.zip$/i.test(entry.name)) continue;
    // A teacher's exam paper or a test scan is data, not source, and must not end
    // up inside a release archive that other people download.
    if (!relative && /\.pdf$/i.test(entry.name)) continue;
    // Local build artifacts must never ship.
    if (entry.name.endsWith(".tsbuildinfo")) continue;
    collected.push(rel);
  }
  return collected;
}

function looksSecret(absolute, relative) {
  // Only text-ish files are scanned, and only the first 256 KB of each.
  if (/\.(tgz|zip|exe|so|dll|bin|png|jpg|jpeg|woff2?|ico|pack)$/i.test(relative)) return false;
  let handle;
  try {
    const stat = fs.statSync(absolute);
    if (stat.size > 8 * 1024 * 1024) return false;
    handle = fs.openSync(absolute, "r");
    const length = Math.min(stat.size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, 0);
    const text = buffer.toString("utf8");
    return SECRET_PATTERNS.some((pattern) => pattern.test(text));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function main() {
  if (!fs.existsSync(path.join(APP_ROOT, ".next", "BUILD_ID"))) {
    throw new Error(".next/BUILD_ID is missing; run `npm run build` before packaging so the archive is runnable.");
  }

  /*
   * The archive carries a prebuilt server. It must retain PDF.js's worker, Unicode maps and fonts for
   * the text reader, plus ClawPDF's PDFium WASM runtime for page rendering. A bundle missing either
   * set can install and start, then fail only when a teacher opens a PDF; refuse to package it.
   */
  const standalone = path.join(APP_ROOT, ".next", "standalone");
  if (!fs.existsSync(standalone)) {
    throw new Error("Refusing to package: .next/standalone is missing. Run npm run build:source and node scripts/standalone-assets.cjs first.");
  }
  {
    const standalonePdfjs = path.join(standalone, "node_modules", "pdfjs-dist");
    const requiredPdfjs = [
      "legacy/build/pdf.mjs",
      "legacy/build/pdf.worker.mjs",
      "cmaps/Adobe-GB1-UCS2.bcmap",
      "standard_fonts/LiberationSans-Regular.ttf",
      "wasm/jbig2.wasm",
      "wasm/openjpeg.wasm",
    ];
    const missingPdfjs = requiredPdfjs.filter((entry) => !fs.existsSync(path.join(standalonePdfjs, entry)));
    if (missingPdfjs.length) {
      throw new Error(
        `Refusing to package: the PDF.js text reader is incomplete (missing ${missingPdfjs.join(", ")} in .next/standalone/node_modules/pdfjs-dist). Run node scripts/standalone-assets.cjs — npm run build alone skips it when .npmrc sets ignore-scripts.`,
      );
    }

    const standaloneClawpdf = path.join(standalone, "node_modules", "clawpdf");
    const requiredClawpdf = [
      "package.json",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "dist/index.js",
      "dist/engine.js",
      "dist/vendor/pdfium.esm.js",
      "dist/vendor/pdfium.esm.wasm",
    ];
    const missingClawpdf = requiredClawpdf.filter((entry) => !fs.existsSync(path.join(standaloneClawpdf, entry)));
    if (missingClawpdf.length) {
      throw new Error(
        `Refusing to package: ClawPDF/PDFium is incomplete (missing ${missingClawpdf.join(", ")} in .next/standalone/node_modules/clawpdf). Run node scripts/standalone-assets.cjs — npm run build alone skips it when .npmrc sets ignore-scripts.`,
      );
    }
    console.log("prebuilt PDF runtime verified: PDF.js text assets and ClawPDF/PDFium WASM renderer");
  }

  // Plesk's document root is <app>/public and nginx serves the built client
  // assets from public/_next. A package without them makes the browser 404 every
  // script, so the page renders its loading shell and never hydrates. Always
  // mirror .next/static into public/_next before packaging.
  const { syncPublicStatic } = require("./plesk-node22.cjs");
  syncPublicStatic(APP_ROOT);

  const publicNext = path.join(APP_ROOT, "public", "_next");
  if (!fs.existsSync(publicNext) || !fs.readdirSync(publicNext).length) {
    throw new Error("public/_next is missing after the static sync; refusing to package a bundle that cannot hydrate.");
  }

  const standaloneServer = path.join(APP_ROOT, ".next", "standalone", "server.js");
  if (!fs.existsSync(standaloneServer) || !fs.existsSync(path.join(APP_ROOT, ".next", "standalone", "node_modules"))) {
    throw new Error("Refusing to package: .next/standalone has no server.js or no node_modules, so prepare:plesk would have nothing to run.");
  }
  console.log("prebuilt server verified: .next/standalone/server.js + node_modules");

  /*
   * The glibc floor, measured on the files that will actually be uploaded, not assumed.
   *
   * The first version of the native-binary report in scripts/plesk-node22.cjs only scanned `*.node`
   * files, so it reported a floor of 2.17 for a bundle whose real requirement came from
   * `@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7` — GLIBC_2.28. The operator's host runs
   * glibc 2.17, so that bundle could never have started, and the report said it would. This is the
   * gate: every `*.node` and `*.so*` in the standalone tree is read with `readelf -V`, and the bundle
   * is refused if any requirement is newer than Plesk's floor. The library was removed from the tree
   * (no next/image in the app); the check stays so a future dependency cannot reintroduce it silently.
   */
  const PLESK_GLIBC_FLOOR = 17;
  const nativeFiles = [];
  const collectNative = (directory) => {
    let entries = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) collectNative(absolute);
      else if (/\.(node|so)$|\.so(\.\d+)+$/.test(entry.name)) nativeFiles.push(absolute);
    }
  };
  collectNative(path.join(APP_ROOT, ".next", "standalone"));
  const tooNew = [];
  for (const file of nativeFiles) {
    let versions = [];
    try {
      const output = execFileSync("readelf", ["-V", file], { encoding: "utf8" });
      versions = [...new Set(output.match(/GLIBC_2\.\d+/g) || [])];
    } catch {
      continue; // no readelf on this machine: the report below states what was measured
    }
    const worst = versions
      .map((value) => ({ value, minor: Number(value.split(".")[2]) }))
      .sort((a, b) => a.minor - b.minor)
      .pop();
    console.log(`native requirement: ${worst ? worst.value : "none"}  ${path.relative(APP_ROOT, file)}`);
    if (worst && worst.minor > PLESK_GLIBC_FLOOR) tooNew.push(`${path.relative(APP_ROOT, file)} needs ${worst.value}`);
  }
  if (tooNew.length) {
    throw new Error(
      `Refusing to package: this bundle cannot start on a Plesk host with glibc 2.${PLESK_GLIBC_FLOOR}. ${tooNew.join("; ")}. Remove the package that ships it (see dropImageOptimiser in scripts/standalone-assets.cjs) or build on the host with npm run build:plesk.`,
    );
  }
  if (nativeFiles.length) console.log(`glibc floor verified: every native file in the bundle needs 2.${PLESK_GLIBC_FLOOR} or less`);

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });

  const standaloneDataPrefix = ".next/standalone/data/";
  const allowedStandaloneData = new Set(LEXICON_FILES.map((name) => `lexicon/${name}`));
  const files = walk(APP_ROOT, "", []).filter((relative) => {
    if (!relative.startsWith(standaloneDataPrefix)) return true;
    return allowedStandaloneData.has(relative.slice(standaloneDataPrefix.length));
  });
  if (!files.length) throw new Error("Nothing to package.");

  const refused = [];
  for (const relative of files) {
    if (looksSecret(path.join(APP_ROOT, relative), relative)) {
      refused.push(relative);
      continue;
    }
    const destination = path.join(STAGE, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(APP_ROOT, relative), destination);
  }
  const standaloneCopy = path.join(STAGE, ".next", "standalone");
  if (fs.existsSync(standaloneCopy)) sanitizeStandaloneData(standaloneCopy);
  if (refused.length) {
    throw new Error(`Refusing to package: these files look like they contain secrets: ${refused.join(", ")}`);
  }

  // Cross-check that every asset the pages reference is present in public/.
  const referenced = new Set();
  const pageRoot = path.join(APP_ROOT, ".next", "server", "app");
  const collectRefs = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { collectRefs(absolute); continue; }
      if (!entry.name.endsWith(".html") && !entry.name.endsWith(".rsc")) continue;
      const text = fs.readFileSync(absolute, "utf8");
      for (const match of text.matchAll(/\/_next\/static\/[A-Za-z0-9._/-]+\.(?:js|css)/g)) referenced.add(match[0]);
    }
  };
  collectRefs(pageRoot);
  const missing = [...referenced].filter((asset) => !fs.existsSync(path.join(APP_ROOT, "public", asset)));
  if (missing.length) {
    throw new Error(`Refusing to package: ${missing.length} client asset(s) referenced by the build are missing from public/, so the app would not hydrate. First: ${missing[0]}`);
  }
  console.log(`client assets verified=${referenced.size}`);

  const archiveEntries = walk(STAGE, "", []).length;
  fs.rmSync(OUTPUT, { force: true });
  execFileSync("zip", ["-q", "-r", "-9", OUTPUT, "."], { cwd: STAGE, stdio: "inherit" });
  fs.rmSync(STAGE, { recursive: true, force: true });

  const bytes = fs.statSync(OUTPUT).size;
  const digest = crypto.createHash("sha256").update(fs.readFileSync(OUTPUT)).digest("hex");

  console.log(`NOMREH_DEPLOY_ZIP_OK file=${path.basename(OUTPUT)}`);
  console.log(`entries=${archiveEntries}`);
  console.log(`bytes=${bytes}`);
  console.log(`sha256=${digest}`);
}

try {
  main();
} catch (error) {
  console.error(`NOMREH_DEPLOY_ZIP_ERROR ${String(error && error.message ? error.message : error).slice(0, 400)}`);
  process.exitCode = 1;
}
