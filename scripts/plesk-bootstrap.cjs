#!/usr/bin/env node
"use strict";

/**
 * Zero-command bootstrap for a host where the operator cannot type anything.
 *
 * Plesk Git deployment copies files; it runs no npm. And the two directories a Next.js site
 * needs to *run* — `node_modules` and `.next` — are exactly the ones no repository carries. So
 * "deploy and it works" needs a first run that does the three jobs a terminal would have done:
 *
 *   1. unpack the Node 22 runtime that ships compressed in `vendor/` (no download, no host Node)
 *   2. unpack the prebuilt application next to the sources
 *   3. stay in the foreground serving HTTP, so whatever supervises this file — Passenger, the
 *      Plesk Node.js app manager, a `start:plesk` script — sees a normal server process.
 *
 * What it deliberately does *not* do: compile, install packages, or reach the network. On a host
 * with no shell access there is nobody to read an npm error, so every failure here is a sentence
 * an operator can act on, in the panel's log.
 *
 * This file must stay Node 17-compatible: on Plesk it is the startup file, so Plesk parses it with
 * whatever `node` the subscription offers — 17 on the operator's account.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const APP_ROOT = path.resolve(__dirname, "..");
const VENDOR = path.join(APP_ROOT, "vendor");
const PAYLOAD = path.join(VENDOR, "nomreh-app.tar.gz");
const APP_MARKER = path.join(APP_ROOT, ".next", "BUILD_ID");
const STAMP = path.join(APP_ROOT, ".nomreh-payload");
/*
 * Resolved at load time, and again after any caller sets NOMREH_DATA_DIR.
 *
 * That is not paranoia: `plesk-repair.cjs` chooses a data directory outside the application root and
 * then asks for the runtime, and a value captured at require-time sent the 30 MB runtime to the
 * default location instead — two directories, one of them invisible.
 */
let DATA_DIR = path.resolve(APP_ROOT, process.env.NOMREH_DATA_DIR || "../nomreh-data");
let RUNTIME_DIR = path.join(DATA_DIR, "runtime");
let NODE_BIN = path.join(RUNTIME_DIR, "node", "bin", "node");
let LOG = path.join(DATA_DIR, "bootstrap.log");
function refreshDataDirectory() {
  DATA_DIR = path.resolve(APP_ROOT, process.env.NOMREH_DATA_DIR || "../nomreh-data");
  RUNTIME_DIR = path.join(DATA_DIR, "runtime");
  NODE_BIN = path.join(RUNTIME_DIR, "node", "bin", "node");
  LOG = path.join(DATA_DIR, "bootstrap.log");
  return DATA_DIR;
}
const NODE_ARCHIVE = path.join(VENDOR, "node-runtime.tar.gz");
// The installer path (`prepare:plesk`) keeps its own verified .tar.xz here. Shipping both would add
// 31 MB to a bundle that the operator uploads over a home connection; the bootstrap writes the
// glibc-2.17 runtime in the *same layout* that installer creates, so either path can follow.
const LEGACY_NODE_ARCHIVE = path.join(APP_ROOT, "scripts", "plesk-runtime", "node-v22.22.3-linux-x64-glibc-217.tar.xz");
const PORT = Number(process.env.PORT || process.env.NOMREH_STANDALONE_PORT || 3000);
const HOST = process.env.NOMREH_HOST || "0.0.0.0";

function say(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    /*
     * 0755, not 0700.
     *
     * The log and the unpacked runtime have to be readable by the account Plesk itself uses to show
     * files and logs in the panel, otherwise a failed start leaves an empty log — the one place the
     * operator was told to look. The secrets live in the database file and in the environment, not
     * here, so this directory does not need to be private.
     */
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o755 });
    fs.appendFileSync(LOG, line + "\n");
  } catch {
    /* A read-only data directory must not stop the server that is otherwise fine. */
  }
}

function fatal(message) {
  say("FAILED: " + message);
  console.error(message);
  process.exit(1);
}

/** The payload's own digest, so an interrupted upload is caught before it becomes a weird crash. */
function digestOf(file) {
  const crypto = require("node:crypto");
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1 << 20);
  const handle = fs.openSync(file, "r");
  try {
    let read;
    while ((read = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest("hex");
}

function extract(archive, destination, label) {
  // tar is present on every Plesk host (it is how the panel unpacks uploads itself). Using it means
  // no dependency has to exist before node_modules exists — the exact chicken-and-egg this file
  // exists to break.
  const result = spawnSync("tar", ["-xzf", archive, "-C", destination], { stdio: "inherit" });
  if (result.error) fatal(`could not run tar to unpack the ${label}: ${result.error.message}`);
  if (result.status !== 0) fatal(`tar failed while unpacking the ${label} (exit ${result.status}).`);
}

/**
 * Record the runtime the same way `scripts/plesk-node22.cjs` does.
 *
 * That installer decides "the runtime is ready" by reading `.nomreh/runtime.json`, not by looking for
 * the binary. Without this file, an installation prepared by the bootstrap would still be told by
 * `prepare:plesk` that no runtime exists, and it would install a second copy.
 */
function writeRuntimeManifest() {
  try {
    /*
     * The manifest records the *unpacked runtime's* version, not `process.versions.node`.
     *
     * On Plesk this file is written by a process running Node 17, so "17.9.1" was recorded for a
     * runtime that ships Node 22 — and the installer path reads this field to decide whether the
     * runtime is usable. The next start then refused to run with "runtime is not ready" while a
     * perfectly good Node 22 binary sat next to it.
     */
    let unpacked = "";
    try {
      unpacked = spawnSync(NODE_BIN, ["-e", "process.stdout.write(process.version)"], { encoding: "utf8" }).stdout || "";
    } catch {
      unpacked = "";
    }
    fs.writeFileSync(
      path.join(RUNTIME_DIR, "runtime.json"),
      `${JSON.stringify({ nodeVersion: unpacked.trim() || process.versions.node, kind: "bundled-glibc-217", installedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o644 },
    );
  } catch (error) {
    say(`note: could not write the runtime manifest (${error.message}); the bootstrap still works.`);
  }
}

function ensureRuntime() {
  refreshDataDirectory();
  if (fs.existsSync(NODE_BIN)) {
    /*
     * A runtime unpacked by an earlier release can carry a manifest naming the host's Node instead of
     * the runtime's. Repair it here rather than re-unpacking 30 MB: the binary is fine, the label was
     * wrong, and the installer path reads that label.
     */
    const manifest = path.join(RUNTIME_DIR, "runtime.json");
    try {
      const recorded = JSON.parse(fs.readFileSync(manifest, "utf8")).nodeVersion || "";
      if (!fs.existsSync(manifest) || recorded !== "v22.22.3") writeRuntimeManifest();
    } catch {
      writeRuntimeManifest();
    }
    return NODE_BIN;
  }
  if (!fs.existsSync(NODE_ARCHIVE)) {
    if (fs.existsSync(LEGACY_NODE_ARCHIVE)) {
      // A repository clone rather than the release bundle: the .tar.xz is here, so unpack that.
      say("Using scripts/plesk-runtime (the repository archive) for the Node 22 runtime…");
      fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o755 });
      const result = spawnSync("tar", ["-xJf", LEGACY_NODE_ARCHIVE, "-C", RUNTIME_DIR], { stdio: "inherit" });
      if (result.status !== 0) {
        fatal(
          result.error
            ? `could not run tar: ${result.error.message}`
            : "tar could not unpack the .tar.xz runtime — this host has no xz support. Deploy the release bundle, which ships a .tar.gz.",
        );
      }
      const inner = fs.readdirSync(RUNTIME_DIR).filter((name) => name.startsWith("node-") && fs.statSync(path.join(RUNTIME_DIR, name)).isDirectory());
      if (!inner.length) fatal("the Node runtime archive unpacked to nothing recognisable.");
      const target = path.join(RUNTIME_DIR, "node");
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(path.join(RUNTIME_DIR, inner[0]), target);
      fs.chmodSync(NODE_BIN, 0o755);
      writeRuntimeManifest();
      say("Node runtime ready.");
      return NODE_BIN;
    }
    fatal(
      "vendor/node-runtime.tar.gz is missing, so no Node 22 runtime can be unpacked. "
      + "Deploy the release bundle (the one that contains vendor/) instead of the repository archive.",
    );
  }
  say("Unpacking the Node 22 runtime (first run only)…");
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o755 });
  extract(NODE_ARCHIVE, RUNTIME_DIR, "Node runtime");
  // The archive contains a single versioned directory; move it to a stable name so the launcher
  // does not have to know the version.
  const unpacked = fs.readdirSync(RUNTIME_DIR).filter((name) => name.startsWith("node-") && fs.statSync(path.join(RUNTIME_DIR, name)).isDirectory());
  if (!unpacked.length) fatal("the Node runtime archive unpacked to nothing recognisable.");
  const target = path.join(RUNTIME_DIR, "node");
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(path.join(RUNTIME_DIR, unpacked[0]), target);
  fs.chmodSync(NODE_BIN, 0o755);
  const version = spawnSync(NODE_BIN, ["-e", "console.log(process.version)"], { encoding: "utf8" });
  if (version.status !== 0) {
    fatal(
      `the unpacked Node 22 runtime does not start on this host: ${(version.stderr || "").trim() || "no output"}. `
      + "This usually means the host's glibc is older than 2.17, which the runtime needs.",
    );
  }
  writeRuntimeManifest();
  say(`Node runtime ready: ${version.stdout.trim()}`);
  return NODE_BIN;
}

function ensureApplication(options = {}) {
  const force = options.force === true;
  if (!fs.existsSync(PAYLOAD)) {
    if (fs.existsSync(APP_MARKER)) return; // A source bundle that was built elsewhere.
    fatal(
      "vendor/nomreh-app.tar.gz is missing and .next is not present either, so there is nothing to serve. "
      + "Deploy the release bundle (with vendor/) rather than the repository archive.",
    );
  }
  /*
   * The stamp is `size:mtime:sha256`.
   *
   * An 80 MB digest takes seconds on a small host, and every restart paid it. Hashing is kept for
   * the case it protects against — a truncated upload with the same size and mtime, which is exactly
   * what a resumable FTP transfer leaves behind — and skipped when the cheap fields already match.
   */
  const stat = fs.statSync(PAYLOAD);
  const cheap = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  let stamp = "";
  try { stamp = fs.readFileSync(STAMP, "utf8").trim(); } catch { /* first run */ }
  const stampCheap = stamp.split(":").slice(0, 2).join(":");
  const fingerprint = stampCheap === cheap ? stamp : `${cheap}:${digestOf(PAYLOAD)}`;
  /*
   * The stamp is not enough on its own.
   *
   * Plesk's Git deployment removes files a commit deleted, and `public/_next` is generated rather
   * than tracked — so a deploy can strip the stylesheets while the payload stamp still matches. The
   * site then loads with no CSS and no obvious cause. Both of the directories that must exist for a
   * working site are checked before the stamp is trusted.
   */
  const essentials = [
    APP_MARKER,
    path.join(APP_ROOT, ".next", "standalone", "server.js"),
    path.join(APP_ROOT, "public", "_next", "static"),
  ];
  const missing = essentials.filter((file) => !fs.existsSync(file));
  if (!force && stamp === fingerprint && !missing.length) {
    say("The prebuilt application is already unpacked.");
    reportPayloadFreshness();
    return;
  }
  if (missing.length) say(`Re-unpacking: ${missing.map((file) => path.relative(APP_ROOT, file)).join(", ")} missing.`);
  say("Unpacking the prebuilt application (first run, or a new release)…");
  extract(PAYLOAD, APP_ROOT, "prebuilt application");
  if (!fs.existsSync(APP_MARKER)) fatal("the application archive did not unpack into .next/ — the upload may be truncated.");
  fs.writeFileSync(STAMP, fingerprint, { mode: 0o600 });
  say("The prebuilt application is ready. Nothing was compiled.");
}

/**
 * Is the running application older than the source that was just deployed?
 *
 * Plesk's Git deployment copies files and runs no commands, so "deployed" and "running" are two
 * different facts, and the panel only shows the first one. A commit that changes `lib/` without a new
 * `vendor/nomreh-app.tar.gz` produces a successful deployment of a server that kept the previous code —
 * which looks like "the fix did not work", not like "the build was never shipped".
 *
 * The payload carries a digest of the source it was packed from (`vendor/nomreh-app.json`, written by
 * `npm run build:bundle`). Comparing it with the source on disk is cheap (a few hundred files, no
 * node_modules) and answers the question exactly. A mismatch is reported, never acted on: replacing a
 * working server on the strength of a digest would be a worse failure than the one being reported.
 */
function reportPayloadFreshness() {
  let manifest;
  let current;
  try {
    manifest = require("./payload-manifest.cjs").readManifest(APP_ROOT);
    current = require("./payload-manifest.cjs").sourceDigest(APP_ROOT);
  } catch {
    return; // no manifest, or a layout without the module: nothing trustworthy to say
  }
  if (manifest && manifest.sourceDigest === current) {
    say(`The running application matches this source (build ${manifest.buildId || "unknown"}).`);
    return;
  }
  say("WARNING: this checkout is NEWER than the application it is serving.");
  say(`  source now      ${current.slice(0, 12)}…`);
  say(`  application     ${manifest ? `${String(manifest.sourceDigest).slice(0, 12)}… (packed ${manifest.packedAt || "unknown"})` : "(no vendor/nomreh-app.json in this deployment)"}`);
  say("  The Git deployment copied source files but no new build, so the old server keeps running.");
  say("  Fix, on a machine that can build: npm run build:plesk && npm run build:bundle, commit both .next and");
  say("  vendor/, then deploy again. The prepared release bundle needs no build at all.");
}

/**
 * Is Phusion Passenger — Plesk's Node.js handler — the thing that started us?
 *
 * This matters more than it looks. Passenger replaces `http.Server.listen` with its own, so the
 * port and socket a process "listens" on are decided by Passenger, and a child process started with
 * `spawn()` inherits none of that: it would listen on a real port for a port number Passenger never
 * told it about, while Passenger waits forever for a handshake that never comes. The visible result
 * is a default Plesk page, which looks like a deployment mistake rather than a process mistake.
 *
 * Four signals are checked, because older Plesk releases set only some of them: the injected global,
 * the spawn/work directory variables, the PASSENGER_* environment block, and the argv, which
 * contains Passenger's own loader.
 */
function passengerActive() {
  if (global.PhusionPassenger) return true;
  if (process.env.PASSENGER_SPAWN_WORK_DIR || process.env.PASSENGER_APP_ENV) return true;
  if (Object.keys(process.env).some((key) => key.startsWith("PASSENGER_"))) return true;
  return process.argv.some((argument) => /passenger|node-loader/i.test(argument));
}

/**
 * Get Plesk's own placeholder page out of the way.
 *
 * A new subscription ships an `index.html` in the document root, and nginx serves `index.html`
 * before it ever proxies to the Node application. The symptom is the most misleading one in this
 * whole setup: a perfect deployment, a running application, and the host's default page — which
 * reads as "the app was never deployed".
 *
 * Only Plesk's placeholder is touched, recognised by the text only it contains, and it is renamed
 * rather than deleted so nothing is lost.
 */
function removePlaceholderIndex() {
  const index = path.join(APP_ROOT, "index.html");
  let content;
  try {
    if (!fs.existsSync(index)) return;
    if (fs.statSync(index).size > 65536) return; // a real page, not a placeholder
    content = fs.readFileSync(index, "utf8");
  } catch {
    return;
  }
  const placeholder = /Web Server's Default Page|This page is used to test the proper operation of|Plesk/i.test(content);
  if (!placeholder) return;
  const backup = `${index}.plesk-default.bak`;
  try {
    fs.renameSync(index, backup);
    say(`Renamed Plesk's placeholder page to ${path.basename(backup)}; nginx would have served it instead of the application.`);
  } catch (error) {
    say(`Could not rename the Plesk placeholder page (${error.message}). Rename or delete index.html in the application root yourself.`);
  }
}

function serve(nodeBinary) {
  /*
   * Under Passenger: re-run *Passenger's own loader* with the Node 22 binary and stay in the
   * foreground until it exits.
   *
   * Phusion Passenger does not run `node server.js`; it runs its loader (node-loader.js, found in the
   * argv), and that loader is what performs the startup handshake and decides the socket. A child
   * process started by `spawn()` inherits none of that, listens on a port Passenger never agreed to,
   * and Passenger waits for a handshake that never arrives — nginx then serves the default page.
   *
   * Passing the same argv to the new binary means the loader itself runs under Node 22, reads the
   * real entry point from its own args.json, and starts this application on the socket Passenger
   * expects. This mirrors scripts/plesk-node22.cjs, the path that already worked on Plesk.
   */
  if (passengerActive() && process.env.NOMREH_NODE22_DELEGATED !== "1") {
    /*
     * First pass: this process is Node 17 on Passenger's loader. Re-enter *that loader* with Node 22
     * and wait. Passenger's loader performs the handshake and decides the socket, so the application
     * has to be started by it, not by a `spawn()` that inherits none of it.
     */
    const entry = process.argv[1];
    if (!entry) fatal("Passenger is active but this process has no entry point argument to hand over.");
    say(`Passenger is supervising this process; re-entering its loader (${path.basename(entry)}) on Node 22.`);
    const result = spawnSync(nodeBinary, process.argv.slice(1), {
      cwd: APP_ROOT,
      env: { ...process.env, NOMREH_NODE22_DELEGATED: "1" },
      stdio: "inherit",
    });
    if (result.error) fatal(`the Node 22 runtime could not take over: ${result.error.message}`);
    process.exit(result.status === null ? 1 : result.status);
  }

  if (passengerActive()) {
    /*
     * Second pass, now on Node 22 *inside Passenger's loader*: serve in this very process.
     *
     * This is the detail that produces a default Plesk page when it is wrong. Passenger replaces
     * `http.Server.listen` inside the process it started; a child process would listen on a real
     * port that nginx never proxies to. Requiring the handler here keeps the patched listen.
     */
    say("Serving inside Passenger's process on the Node 22 runtime.");
    process.env.NODE_ENV = "production";
    /*
     * Load the prebuilt server *in this process*, never as a child.
     *
     * Passenger replaces `http.Server.listen` inside the process it started, and that patch is what
     * performs the startup handshake and decides the socket. Anything spawned inherits no patch, so
     * it either listens somewhere nginx never reaches or waits for a handshake that never comes —
     * the two symptoms that look like "default page" and "500" respectively.
     *
     * `require` of the standalone server keeps the patch: it is the same process, so the same patched
     * prototype. HOSTNAME is cleared of Plesk's machine name first, because the standalone server
     * binds to it and Plesk sets it to something like lp149.radcom.hosting.
     */
    process.env.HOSTNAME = process.env.NOMREH_HOST || "0.0.0.0";
    const standalone = path.join(APP_ROOT, ".next", "standalone", "server.js");
    if (!fs.existsSync(standalone)) fatal("the prebuilt server is missing; run: npm run repair:plesk");
    process.chdir(path.dirname(standalone));
    require(standalone);
    return;
  }

  // No Passenger (a `start:plesk` script, a container, a manual run): an ordinary child that owns
  // the HTTP port and is supervised by whatever started us.
  const server = path.join(APP_ROOT, "scripts", "next-server.cjs");
  const child = spawn(nodeBinary, [server], {
    cwd: APP_ROOT,
    env: { ...process.env, NODE_ENV: "production", PORT: String(PORT), NOMREH_HOST: HOST, NOMREH_NODE22_DELEGATED: "1" },
    stdio: "inherit",
  });
  const forward = (signal) => {
    child.kill(signal);
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    timer.unref();
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  child.on("error", (error) => fatal(`the application process could not start: ${error.message}`));
  child.on("exit", (code, signal) => {
    if (signal) say(`the application stopped with ${signal}`);
    process.exit(code === null ? 1 : code);
  });
}

function run() {
  say(`Nomreh bootstrap on Node ${process.version} in ${APP_ROOT}`);
  say(`Passenger: ${passengerActive() ? "yes" : "no"}; PORT: ${process.env.PORT || "(unset)"}; startup file: ${process.argv[1] || "(unknown)"}`);
  removePlaceholderIndex();
  ensureApplication();
  const nodeBinary = ensureRuntime();
  serve(nodeBinary);
}

if (require.main === module) run();

module.exports = { ensureApplication, ensureRuntime, reportPayloadFreshness, passengerActive, refreshDataDirectory, removePlaceholderIndex, run };
