"use strict";
/**
 * Build the whole platform for Windows — one .exe.
 *
 * Order of work, and why:
 *   1. `next build` with `output: "standalone"`, which is the server plus only the packages it
 *      actually uses;
 *   2. copy the static assets Next.js expects beside it (a standalone folder does not include
 *      them, and without them every page renders unstyled);
 *   3. tar that folder and gzip it, then base64 it into the launcher because Node's SEA holds
 *      exactly one script;
 *   4. inject that script into a copy of `node.exe` with postject.
 *
 * The last step is why this runs on a Windows runner: the script cannot carry a Windows PE
 * header, and the peer binary has to be a real `node.exe`.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const { writeTar } = require("./archive.cjs");

const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(__dirname, "dist");
const VERSION = "1.0.0";

function run(command, args, options = {}) {
  // `shell: true` only for .cmd shims on Windows, where execFile cannot find `npx.cmd`.
  return execFileSync(command, args, { stdio: "inherit", cwd: ROOT, ...options });
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    const dest = path.join(to, name);
    const stat = fs.statSync(src);
    if (stat.isDirectory()) copyTree(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

/**
 * Strip the parts of the standalone folder that belong to the *build* machine.
 *
 * Next.js copies whole packages, so the folder holds sharp's and canvas' binaries for every
 * platform it could find — 61 MB of Linux and musl binaries that a Windows run would never
 * load. Removing the ones this run cannot use is not cosmetic: it is the difference between a
 * file people can download and one they can't.
 */
function prunePlatformBinaries(dir) {
  if (process.platform !== "win32") return { removed: 0 };
  let removed = 0;
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) { walk(full); continue; }
      const linux = /(linux|darwin|musl|android|freebsd)/i.test(name);
      // One known-good file per package is per platform; drop only foreign platform files.
      const foreign = linux && /\.(node|so|dylib)(\.|$)/i.test(name);
      if (foreign) { fs.rmSync(full, { force: true }); removed += 1; }
    }
  };
  walk(dir);
  return { removed };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  console.log("  building the platform…");
  run(process.platform === "win32" ? "npx.cmd" : "npx", ["next", "build", "--webpack"], { shell: process.platform === "win32" });

  const standalone = path.join(ROOT, ".next", "standalone");
  if (!fs.existsSync(path.join(standalone, "server.js"))) throw new Error("next build produced no standalone server");
  // Static assets and the public folder live outside the standalone output by design.
  copyTree(path.join(ROOT, ".next", "static"), path.join(standalone, ".next", "static"));
  if (fs.existsSync(path.join(ROOT, "public"))) copyTree(path.join(ROOT, "public"), path.join(standalone, "public"));

  const pruned = prunePlatformBinaries(standalone);
  if (pruned.removed) console.log(`  removed ${pruned.removed} foreign platform binaries`);

  // Staged outside the repository on purpose: a copy of the sources under `tools/` is inside
  // the TypeScript program, and `next build` then type-checks the copy too.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-app-"));
  copyTree(standalone, staging);
  // The vocabulary travels with the app: the review pass cannot check a reading without it.
  const lexicon = path.join(ROOT, "data", "lexicon", "fa-words.txt");
  if (fs.existsSync(lexicon)) {
    fs.mkdirSync(path.join(staging, "data", "lexicon"), { recursive: true });
    fs.copyFileSync(lexicon, path.join(staging, "data", "lexicon", "fa-words.txt"));
  } else {
    console.log("  warning: no lexicon found — the reading review will report «unknown» for every word");
  }

  console.log("  packing…");
  const tarFile = path.join(OUT, "app.tar");
  const stats = writeTar(staging, tarFile);
  fs.rmSync(staging, { recursive: true, force: true });
  const packed = zlib.gzipSync(fs.readFileSync(tarFile), { level: 9 });
  fs.rmSync(tarFile, { force: true });
  const base64 = packed.toString("base64");
  console.log(`  ${stats.entries} files, ${(stats.bytes / 1024 / 1024).toFixed(1)} MB → ${(packed.length / 1024 / 1024).toFixed(1)} MB packed, ${(base64.length / 1024 / 1024).toFixed(0)} MB as base64`);

  const launcher = fs.readFileSync(path.join(__dirname, "platform.cjs"), "utf8");
  const entry = path.join(OUT, "sea-entry.js");
  fs.writeFileSync(entry, [
    "// Generated: the whole platform, embedded as a gzipped archive.",
    `globalThis.__NOMREH_APP = ${JSON.stringify(base64)};`,
    launcher.replace(/^#![^\n]*\n/, ""),
  ].join("\n"), "utf8");

  const seaConfig = path.join(OUT, "sea-config.json");
  fs.writeFileSync(seaConfig, JSON.stringify({
    main: entry,
    output: path.join(OUT, "sea-prep.blob"),
    disableExperimentalSEAWarning: true,
    // The launcher spawns the server as a separate process, so the blob does not need to be
    // mapped into this one.
    useSnapshot: false,
    useCodeCache: false,
  }, null, 2));
  run(process.execPath, ["--experimental-sea-config", seaConfig]);

  const target = path.join(OUT, "nomreh-platform.exe");
  // Unlinked first: copying onto a file that a smoke test is still executing fails with
  // ETXTBSY, which looks like a build error and is not one.
  fs.rmSync(target, { force: true });
  fs.copyFileSync(process.execPath, target);

  // postject is fetched from the npm registry and verified, because a build that only works
  // where somebody ran `npm install` first is not a build.
  const postject = path.join(ROOT, "node_modules", "postject", "dist", "cli.js");
  if (!fs.existsSync(postject)) throw new Error("postject is not installed; the build needs it to inject the blob");
  run(process.execPath, [postject, target, "NODE_SEA_BLOB", path.join(OUT, "sea-prep.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"]);

  for (const temp of [entry, seaConfig, path.join(OUT, "sea-prep.blob")]) fs.rmSync(temp, { force: true });
  const size = fs.statSync(target).size;
  console.log(`  ${target} (${(size / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`  version ${VERSION}, ${os.platform()}-${os.arch()}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
