#!/usr/bin/env node
"use strict";

/**
 * Domain-local Node 22 bootstrap for Plesk accounts exposing only an older
 * Node.js runtime. Node 17 can run this file; all application installs,
 * builds, native-module checks and production requests use Node 22.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { spawn, spawnSync } = require("node:child_process");

const NODE_VERSION = "22.22.3";
const NODE_TAG = `v${NODE_VERSION}`;
const APP_ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.resolve(APP_ROOT, process.env.NOMREH_DATA_DIR || "../nomreh-data");
const RUNTIME_ROOT = path.join(DATA_DIR, "runtime");
const ACTIVE_DIR = path.join(RUNTIME_ROOT, "node");
const ACTIVE_NODE = path.join(ACTIVE_DIR, "bin", process.platform === "win32" ? "node.exe" : "node");
const MANIFEST_FILE = path.join(RUNTIME_ROOT, "runtime.json");
const PROGRESS_FILE = path.join(DATA_DIR, "build-progress.txt");
const LOCK_FILE = path.join(RUNTIME_ROOT, "install.lock");
const BOOTSTRAP_PACKAGE = path.join(__dirname, "plesk-runtime");
const LEGACY_NODE = {
  archive: `node-${NODE_TAG}-linux-x64-glibc-217.tar.xz`,
  directory: `node-${NODE_TAG}-linux-x64-glibc-217`,
  urls: [
    `https://cdn.npmmirror.com/binaries/node-unofficial-builds/${NODE_TAG}/node-${NODE_TAG}-linux-x64-glibc-217.tar.xz`,
    `https://registry.npmmirror.com/-/binary/node-unofficial-builds/${NODE_TAG}/node-${NODE_TAG}-linux-x64-glibc-217.tar.xz`,
    `https://unofficial-builds.nodejs.org/download/release/${NODE_TAG}/node-${NODE_TAG}-linux-x64-glibc-217.tar.xz`,
  ],
  sha256: "5de83ffe678e6c478b7be75708458c2a2f552c300c8a24fb4bdcd1574cb7e132",
  size: 31403312,
};

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

let progressStartedAt = 0;
let progressEnabled = false;

function progress(stage, status = "RUNNING") {
  if (!progressEnabled) return;
  const elapsed = Math.max(0, Math.round((Date.now() - progressStartedAt) / 1000));
  console.log(`[Nomreh ${status}; ${elapsed}s] ${stage}`);
  try {
    ensureDirectory(DATA_DIR);
    fs.writeFileSync(PROGRESS_FILE, [
      `Nomreh build status: ${status}`,
      `Stage: ${stage}`,
      `Elapsed seconds: ${elapsed}`,
      `Process ID: ${process.pid}`,
      `Updated at: ${new Date().toISOString()}`,
      "",
    ].join("\n"), { mode: 0o600 });
  } catch (error) {
    console.error(`The progress report could not be written: ${error.message}`);
  }
}

function removeRuntimePath(candidate) {
  if (!inside(RUNTIME_ROOT, candidate) || candidate === RUNTIME_ROOT) {
    throw new Error("Refusing to remove a path outside Nomreh's runtime directory.");
  }
  fs.rmSync(candidate, { recursive: true, force: true });
}

function temporaryPath(prefix) {
  return path.join(RUNTIME_ROOT, `.${prefix}-${process.pid}-${Date.now()}`);
}

function safeChildErrorDetails(value) {
  return String(value || "").split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/secret|token|password|credential|api[ ._-]?key|authorization|cookie/i.test(line))
    .map((line) => line.replace(/(https?:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, "$1[redacted]@").slice(0, 260))
    .slice(-10).join(" | ").slice(0, 1400);
}

function execute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || APP_ROOT,
    env: options.env || process.env,
    // Keep normal build stdout live, but retain a bounded sanitized error
    // context when a shared-host child exits without a useful progress stage.
    stdio: ["inherit", "inherit", "pipe"],
    encoding: "utf8",
    timeout: options.timeout || 0,
  });
  if (result.status === 0 && result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const details = safeChildErrorDetails(result.stderr);
    throw new Error(`${path.basename(command)} exited with status ${result.status ?? "unknown"}.${details ? ` ${details}` : ""}`);
  }
}

function hostNpmInvocation() {
  const npmCli = process.env.npm_execpath;
  if (npmCli && fs.existsSync(npmCli)) {
    return { command: process.execPath, args: [npmCli], npmCli };
  }
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", args: [], npmCli: "" };
}

function runHostNpm(args, cwd) {
  const invocation = hostNpmInvocation();
  execute(invocation.command, [...invocation.args, ...args], {
    cwd,
    env: { ...process.env, NODE_OPTIONS: "", npm_config_engine_strict: "false" },
  });
}

function runtimeEnvironment(runtime) {
  const npmCli = hostNpmInvocation().npmCli;
  const entries = [path.dirname(runtime.nodeBinary), path.join(APP_ROOT, "node_modules", ".bin"), process.env.PATH || ""];
  return {
    ...process.env,
    PATH: entries.join(path.delimiter),
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    NOMREH_NPM_EXECPATH: npmCli,
    npm_config_engine_strict: "false",
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

function runRuntimeNpm(runtime, args, extraEnvironment = {}) {
  const invocation = hostNpmInvocation();
  const command = invocation.npmCli ? runtime.nodeBinary : invocation.command;
  const prefix = invocation.npmCli ? [invocation.npmCli] : [];
  execute(command, [...prefix, ...args], {
    cwd: APP_ROOT,
    env: { ...runtimeEnvironment(runtime), ...extraEnvironment },
  });
}

/** Runs a script with the project-local Node 22 (not npm, so no lifecycle hooks are involved). */
function runRuntimeNode(runtime, args, extraEnvironment = {}) {
  execute(runtime.nodeBinary, args, {
    cwd: APP_ROOT,
    env: { ...runtimeEnvironment(runtime), ...extraEnvironment },
  });
}

function probeNode(nodeBinary) {
  const result = spawnSync(nodeBinary, ["-p", "process.version"], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  const details = `${result.stderr || ""}${result.error ? `\n${result.error.message}` : ""}`.trim();
  return {
    ok: result.status === 0 && result.stdout.trim() === NODE_TAG,
    version: result.stdout ? result.stdout.trim() : "",
    details,
  };
}

function readActiveRuntime(verify = true) {
  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf8"));
    if (manifest.nodeVersion !== NODE_VERSION || !fs.existsSync(ACTIVE_NODE)) return null;
    if (verify && !probeNode(ACTIVE_NODE).ok) return null;
    return { nodeBinary: ACTIVE_NODE, kind: manifest.kind || "unknown" };
  } catch {
    return null;
  }
}

function writeManifest(kind) {
  const temporary = `${MANIFEST_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ nodeVersion: NODE_VERSION, kind, installedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, MANIFEST_FILE);
}

function activateBinary(sourceBinary, kind, licenseFile) {
  const staging = temporaryPath("activate");
  ensureDirectory(path.dirname(path.join(staging, "bin", "node")));
  const targetBinary = path.join(staging, "bin", path.basename(ACTIVE_NODE));
  try {
    try {
      fs.linkSync(sourceBinary, targetBinary);
    } catch {
      fs.copyFileSync(sourceBinary, targetBinary);
    }
    fs.chmodSync(targetBinary, 0o755);
    if (licenseFile && fs.existsSync(licenseFile)) fs.copyFileSync(licenseFile, path.join(staging, "LICENSE"));
    const probe = probeNode(targetBinary);
    if (!probe.ok) throw new Error(`Node ${NODE_VERSION} could not start.${probe.details ? `\n${probe.details}` : ""}`);
    if (fs.existsSync(ACTIVE_DIR)) removeRuntimePath(ACTIVE_DIR);
    fs.renameSync(staging, ACTIVE_DIR);
    writeManifest(kind);
    return { nodeBinary: ACTIVE_NODE, kind };
  } finally {
    if (fs.existsSync(staging)) removeRuntimePath(staging);
  }
}

function installOfficialRuntime() {
  const staging = temporaryPath("official");
  ensureDirectory(staging);
  try {
    for (const filename of ["package.json", "package-lock.json"]) {
      fs.copyFileSync(path.join(BOOTSTRAP_PACKAGE, filename), path.join(staging, filename));
    }
    console.log(`Installing Nomreh's private Node ${NODE_VERSION} runtime from the pinned npm package…`);
    progress("Downloading the standard Node 22 runtime package");
    runHostNpm(["ci", "--ignore-scripts=false", "--engine-strict=false", "--no-audit", "--no-fund"], staging);
    const sourceBinary = path.join(staging, "node_modules", "node", "bin", path.basename(ACTIVE_NODE));
    const probe = probeNode(sourceBinary);
    if (!probe.ok) throw new Error(`The standard Node binary is incompatible with this host.${probe.details ? `\n${probe.details}` : ""}`);
    const licenseFile = path.join(staging, "node_modules", "node", "node_modules", `node-${process.platform}-${process.arch}`, "LICENSE");
    return activateBinary(sourceBinary, "npm-official", licenseFile);
  } finally {
    if (fs.existsSync(staging)) removeRuntimePath(staging);
  }
}

async function downloadVerified(url, destination, expectedSha256, redirects = 0) {
  if (redirects > 5) throw new Error("Too many redirects while downloading the Node runtime.");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("The Node runtime download must use HTTPS.");
  const response = await new Promise((resolve, reject) => {
    const request = https.get(parsed, { headers: { "User-Agent": "Nomreh-Plesk-Runtime/1.0" } }, resolve);
    request.setTimeout(60000, () => request.destroy(new Error("The Node runtime download timed out.")));
    request.on("error", reject);
  });
  if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
    response.resume();
    return downloadVerified(new URL(response.headers.location, parsed).toString(), destination, expectedSha256, redirects + 1);
  }
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`Node runtime download returned HTTP ${response.statusCode}.`);
  }
  const hash = crypto.createHash("sha256");
  let size = 0;
  let nextProgress = 8 * 1024 * 1024;
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) {
        callback(new Error("The Node runtime archive exceeded the allowed 64 MiB."));
        return;
      }
      hash.update(chunk);
      if (size >= nextProgress) {
        const received = Math.floor(size / (1024 * 1024));
        console.log(`Downloaded ${received} MiB of the compatible Node runtime…`);
        progress(`Downloading the compatible Node runtime (${received} MiB received)`);
        nextProgress += 8 * 1024 * 1024;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(response, meter, fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }));
    if (hash.digest("hex") !== expectedSha256) throw new Error("The Node runtime archive failed SHA-256 verification.");
    console.log(`Verified the ${Math.ceil(size / (1024 * 1024))} MiB Node runtime download.`);
  } catch (error) {
    if (fs.existsSync(destination)) fs.unlinkSync(destination);
    throw error;
  }
}

async function downloadVerifiedWithRetry(urls, destination, expectedSha256) {
  let lastError;
  let lastHost = "unknown";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const url = urls[(attempt - 1) % urls.length];
    const host = new URL(url).host;
    lastHost = host;
    try {
      if (attempt > 1) console.log(`Retrying the compatible Node runtime download (${attempt}/4)…`);
      console.log(`Download source: ${host}`);
      progress(`Downloading the compatible Node runtime from ${host} (attempt ${attempt}/4)`);
      await downloadVerified(url, destination, expectedSha256);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Download attempt ${attempt} from ${host} did not complete: ${message}`);
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`The compatible Node runtime download failed after 4 attempts. Last source: ${lastHost}. Last error: ${message}`);
}

async function verifyLegacyArchive(archive) {
  if (fs.statSync(archive).size !== LEGACY_NODE.size) throw new Error("The Node runtime archive has an unexpected size.");
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (hash.digest("hex") !== LEGACY_NODE.sha256) throw new Error("The Node runtime archive failed SHA-256 verification.");
}

async function installLegacyRuntime() {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("No compatible domain-local Node runtime is available for this platform.");
  }
  const bundledArchive = path.join(BOOTSTRAP_PACKAGE, LEGACY_NODE.archive);
  const downloadedArchive = path.join(RUNTIME_ROOT, `.${LEGACY_NODE.archive}.${process.pid}.tmp`);
  const hasBundledArchive = fs.existsSync(bundledArchive);
  const archive = hasBundledArchive ? bundledArchive : downloadedArchive;
  const staging = temporaryPath("glibc-217");
  ensureDirectory(staging);
  try {
    console.log("Standard Node is not compatible; trying the Node.js community glibc-2.17 build with checksum verification…");
    if (hasBundledArchive) {
      console.log("Using the verified Node runtime archive bundled in the GitHub deployment.");
      progress("Verifying the compatible Node runtime archive bundled with Nomreh");
    } else {
      progress("Preparing to download the compatible glibc-2.17 Node runtime");
      await downloadVerifiedWithRetry(LEGACY_NODE.urls, archive, LEGACY_NODE.sha256);
    }
    await verifyLegacyArchive(archive);
    progress("Extracting and testing the compatible Node runtime");
    execute("tar", ["-xJf", archive, "-C", staging], { cwd: RUNTIME_ROOT, timeout: 120000 });
    const sourceRoot = path.join(staging, LEGACY_NODE.directory);
    return activateBinary(path.join(sourceRoot, "bin", "node"), "nodejs-unofficial-glibc-217", path.join(sourceRoot, "LICENSE"));
  } finally {
    if (!hasBundledArchive && fs.existsSync(downloadedArchive)) fs.unlinkSync(downloadedArchive);
    if (fs.existsSync(staging)) removeRuntimePath(staging);
  }
}

async function ensureRuntime() {
  const existing = readActiveRuntime();
  if (existing) return existing;
  ensureDirectory(RUNTIME_ROOT);
  let lock;
  try {
    lock = fs.openSync(LOCK_FILE, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") {
      try {
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > 15 * 60 * 1000) {
          fs.unlinkSync(LOCK_FILE);
          lock = fs.openSync(LOCK_FILE, "wx", 0o600);
        }
      } catch { /* Another installer may have completed. */ }
    }
    if (lock === undefined) throw new Error("Another Nomreh runtime installation is still running. Wait for it to finish, then run the build again.");
  }
  try {
    const concurrent = readActiveRuntime();
    if (concurrent) return concurrent;
    try {
      return installOfficialRuntime();
    } catch (error) {
      console.error(`Standard local runtime setup did not complete: ${error.message}`);
      return await installLegacyRuntime();
    }
  } finally {
    if (lock !== undefined) fs.closeSync(lock);
    try { fs.unlinkSync(LOCK_FILE); } catch { /* Already released. */ }
  }
}

function installDependencies(runtime) {
  console.log("Installing application dependencies with the domain-local Node 22…");
  /*
   * `npm ci` when the lockfile is here, `npm install` only when it is not.
   *
   * `ci` is the difference between "this build is the commit" and "this build is whatever npm
   * resolved today": it installs the exact versions in package-lock.json, refuses to touch it, and
   * fails loudly if the lockfile and package.json disagree instead of silently upgrading a package
   * under a production build. The previous script used `install` here, which is how a host can end
   * up building a different dependency tree than the one that was tested.
   *
   * `--ignore-scripts` stays: every native dependency this project uses ships a prebuilt binary
   * (there is no gyp compile step), and .npmrc already sets it for the same reason.
   */
  const hasLock = fs.existsSync(path.join(APP_ROOT, "package-lock.json"));
  runRuntimeNpm(runtime, [
    hasLock ? "ci" : "install",
    "--include=dev",
    "--omit=optional",
    "--ignore-scripts",
    "--engine-strict=false",
    "--no-audit",
    "--no-fund",
  ]);
}

function stashObsoleteRouteConflicts(root = APP_ROOT) {
  const obsolete = path.join(root, "app", "(workspace)", "admin", "page.tsx");
  const replacement = path.join(root, "app", "admin", "page.tsx");
  if (!fs.existsSync(obsolete) || !fs.existsSync(replacement)) return { obsolete, backup: "", moved: false };
  const backup = `${obsolete}.nomreh-obsolete`;
  if (!inside(root, obsolete) || !inside(root, backup) || fs.existsSync(backup)) {
    throw new Error("Refusing to replace an existing obsolete-route backup.");
  }
  // Archive extraction intentionally preserves deleted files. Keep the old
  // source as a non-route backup instead of deleting it or losing rollback.
  fs.renameSync(obsolete, backup);
  return { obsolete, backup, moved: true };
}

function restoreObsoleteRouteConflicts(stash) {
  if (!stash?.moved || !fs.existsSync(stash.backup) || fs.existsSync(stash.obsolete)) return;
  fs.renameSync(stash.backup, stash.obsolete);
}

function stashPublicStaticForBuild(root = APP_ROOT) {
  const publicNext = path.join(root, "public", "_next");
  const backup = path.join(root, `.nomreh-public-next-backup-${process.pid}-${Date.now()}`);
  if (!inside(root, publicNext) || publicNext === root || !inside(root, backup) || backup === root || fs.existsSync(backup)) {
    throw new Error("Refusing to stash Nomreh static assets at an unsafe path.");
  }
  if (!fs.existsSync(publicNext)) return { root, publicNext, backup, moved: false };
  fs.renameSync(publicNext, backup);
  return { root, publicNext, backup, moved: true };
}

function restorePublicStaticAfterBuild(stash, keepBackup = false) {
  if (!stash?.moved || !fs.existsSync(stash.backup)) return;
  if (!inside(stash.root, stash.publicNext) || !inside(stash.root, stash.backup)) throw new Error("Refusing to restore Nomreh static assets at an unsafe path.");
  if (fs.existsSync(stash.publicNext)) fs.rmSync(stash.publicNext, { recursive: true, force: true });
  if (keepBackup) fs.cpSync(stash.backup, stash.publicNext, { recursive: true, force: false, errorOnExist: false });
  else fs.renameSync(stash.backup, stash.publicNext);
}

function discardPublicStaticBackup(stash) {
  if (!stash?.moved || !fs.existsSync(stash.backup)) return;
  if (!inside(stash.root, stash.backup) || stash.backup === stash.root) throw new Error("Refusing to remove a Nomreh static backup at an unsafe path.");
  fs.rmSync(stash.backup, { recursive: true, force: true });
}

function syncPublicStatic(root = APP_ROOT) {
  const source = path.join(root, ".next", "static");
  const publicNext = path.join(root, "public", "_next");
  const target = path.join(publicNext, "static");
  if (!fs.existsSync(path.join(root, ".next", "BUILD_ID")) || !fs.existsSync(source) || !fs.statSync(source).isDirectory() || !fs.readdirSync(source).length) {
    throw new Error("The completed Next.js static assets were not found; public assets were not changed.");
  }

  fs.mkdirSync(publicNext, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const staging = path.join(publicNext, `.static-staging-${suffix}`);
  const backup = path.join(publicNext, `.static-backup-${suffix}`);
  for (const candidate of [staging, backup, target]) {
    if (!inside(publicNext, candidate) || candidate === publicNext) throw new Error("Refusing to manage a static-asset path outside Nomreh's public/_next directory.");
  }

  let backupCreated = false;
  try {
    fs.cpSync(source, staging, { recursive: true, force: false, errorOnExist: true });
    if (!fs.readdirSync(staging).length) throw new Error("The staged Next.js public assets were empty.");
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      backupCreated = true;
    }
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (backupCreated && fs.existsSync(backup) && !fs.existsSync(target)) {
        fs.renameSync(backup, target);
        backupCreated = false;
      }
      throw error;
    }
    if (backupCreated) {
      fs.rmSync(backup, { recursive: true, force: true });
      backupCreated = false;
    }
  } finally {
    if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log("Nomreh public static assets are ready for nginx in public/_next/static.");
  return target;
}

function compactProduction(runtime) {
  execute(runtime.nodeBinary, [path.join(APP_ROOT, "scripts", "compact-production.cjs")], {
    cwd: APP_ROOT,
    env: runtimeEnvironment(runtime),
  });
}




/**
 * Every native binary this bundle will load, and the oldest glibc it demands.
 *
 * Measured with `readelf -V` on the shipped files:
 *
 *   @napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node   → GLIBC_2.16
 *   @img/sharp-linux-x64/lib/sharp-linux-x64-0.35.5.node    → GLIBC_2.17
 *   @img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7  → GLIBC_2.28   ← the real floor
 *
 * The third line is why the first version of this function was wrong: it only looked at `*.node`
 * files, so a bundle whose actual requirement came from a `.so` reported 2.17 and an operator on a
 * glibc 2.17 host (CentOS 7 family, still common on Plesk) was told the bundle would run. It does
 * not. Both shapes are scanned now. The library itself is gone from the bundle (no `next/image`
 * anywhere — see dropImageOptimiser in scripts/standalone-assets.cjs), so the floor is 2.17, but the
 * measurement must not depend on that being true.
 */
const NATIVE_FILE = /\.(node|so)$|\.so(\.\d+)+$/;

function nativeRequirements() {
  const root = path.join(APP_ROOT, ".next", "standalone", "node_modules");
  const findings = [];
  const walk = (directory) => {
    let entries = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { walk(absolute); continue; }
      if (!NATIVE_FILE.test(absolute)) continue;
      let newest = "";
      try {
        const output = spawnSync("readelf", ["-V", absolute], { encoding: "utf8" }).stdout || "";
        const versions = [...new Set(output.match(/GLIBC_2\.\d+/g) || [])]
          .sort((a, b) => Number(a.split(".")[2]) - Number(b.split(".")[2]));
        newest = versions[versions.length - 1] || "none";
      } catch {
        newest = "unknown";
      }
      findings.push({ file: path.relative(APP_ROOT, absolute), glibc: newest });
    }
  };
  walk(root);
  return findings;
}

function reportNativeRequirements() {
  const findings = nativeRequirements();
  if (!findings.length) return;
  /*
   * Sort by the numeric minor version, not by string. "GLIBC_2.8" sorts after "GLIBC_2.17" as text,
   * and the first run of this function duly reported a floor of 2.8 for a bundle whose real floor is
   * 2.17 — the exact number an operator would compare against their host and get wrong.
   */
  const minor = (value) => Number(String(value).replace("GLIBC_2.", ""));
  const floor = findings
    .map((item) => item.glibc)
    .filter((value) => /^GLIBC_2\.\d+$/.test(value))
    .sort((a, b) => minor(a) - minor(b))
    .pop();
  console.log(`Native binaries in this bundle: ${findings.length}.`);
  for (const item of findings) console.log(`  ${String(item.glibc).padEnd(11)} ${item.file}`);
  if (floor) console.log(`This bundle needs glibc ${floor} or newer on the host.`);
  return floor;
}

/**
 * Does the production runtime work on *this* host?
 *
 * Two things are checked, and both are the ones that have actually failed here: `node:sqlite` opens
 * (Node 22 feature, absent on the host's own Node 17) and `@napi-rs/canvas` draws a pixel (a native
 * binary compiled against a different glibc loads or does not).
 *
 * The canvas is required from the tree that will serve, not from the repository root. That
 * distinction is the whole difference between a real check and a decorative one: a prepared bundle
 * ships `.next/standalone/node_modules` and no root `node_modules` at all, so a root-level require
 * fails with MODULE_NOT_FOUND — which reads exactly like "your host cannot run this build" while
 * actually meaning "the check looked in a folder that is not there". Found by extracting the deploy
 * archive into an empty directory and running prepare:plesk in it, the way the host does.
 */
function smokeRuntime(runtime) {
  const standaloneModules = path.join(APP_ROOT, ".next", "standalone", "node_modules");
  const canvasRoot = fs.existsSync(path.join(standaloneModules, "@napi-rs", "canvas"))
    ? standaloneModules
    : APP_ROOT;
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE smoke (value INTEGER)");
    database.prepare("INSERT INTO smoke VALUES (?)").run(22);
    if (database.prepare("SELECT value FROM smoke").get().value !== 22) throw new Error("SQLite smoke failed");
    database.close();
    const canvasPath = ${JSON.stringify(require.resolve("@napi-rs/canvas", { paths: [canvasRoot] }))};
    const { createCanvas } = require(canvasPath);
    const canvas = createCanvas(4, 4);
    const context = canvas.getContext("2d");
    context.fillStyle = "#162a68";
    context.fillRect(0, 0, 4, 4);
    if (canvas.toBuffer("image/png").length < 20) throw new Error("Canvas smoke failed");
    console.log("Node " + process.version + ", SQLite and canvas are ready (canvas from " + canvasPath.split("node_modules").slice(-1)[0].replace(/^\\//, "") + ").");
  `;
  execute(runtime.nodeBinary, ["-e", source], { cwd: APP_ROOT, env: runtimeEnvironment(runtime) });
}

/**
 * A bundle that ships its own build, for a host that cannot be asked to compile.
 *
 * The full path (`build:plesk`) installs dependencies with a domain-local Node 22 and runs Next:
 * correct, and slow — on a small shared host it is minutes of CPU and a lot of memory, and if the
 * host's glibc is older than the box that built this bundle, the compiler that runs is a WASM one
 * and it crawls. The prepared path does something different and much smaller:
 *
 *   1. take the vendored Node 22 runtime out of the archive and verify its sha256 (already done by
 *      ensureRuntime — the same code, the same check);
 *   2. confirm `.next/standalone` is present, because that is the prebuilt server;
 *   3. run the same smoke test the build path runs: node:sqlite, and @napi-rs/canvas actually
 *      drawing a pixel. That single check is what proves the native module in the bundle matches
 *      *this* host's libc — the one thing that cannot be judged from the machine that built it;
 *   4. write nothing else.
 *
 * Then `npm run start:plesk` serves it, and `server.js` — the file Plesk boots on Node 17 — hands
 * over to the vendored runtime.
 */
async function prepare() {
  progressStartedAt = Date.now();
  progressEnabled = true;
  progress("Checking or installing the private Node 22 runtime");
  const runtime = await ensureRuntime();
  const standalone = path.join(APP_ROOT, ".next", "standalone");
  if (!fs.existsSync(path.join(standalone, "server.js"))) {
    throw new Error("This bundle has no prebuilt server (.next/standalone is missing). Use it from a release archive built with NOMREH_DEPLOY_PREPARED=1, or run build:plesk instead.");
  }
  if (!fs.existsSync(path.join(standalone, "node_modules"))) {
    throw new Error("The prebuilt server has no node_modules; the bundle was not built as a standalone output.");
  }
  progress("Verifying the prebuilt server against this host");
  // Two checks, in this order: say what the bundle needs, then prove it loads here. A failure after
  // the first line names the file and the minimum instead of leaving a stack trace.
  const floor = reportNativeRequirements();
  try {
    smokeRuntime(runtime);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The prebuilt server could not load on this host${floor ? ` (it needs glibc ${floor})` : ""}: ${message}\n`
      + "Run build:plesk on this host instead: it compiles against this machine's libc rather than this bundle's.",
    );
  }
  progress("The prebuilt server is ready", "OK");
  console.log("");
  console.log("Nothing was compiled. Next: npm run start:plesk");
  console.log("If the canvas smoke test above failed, this host's glibc is older than the bundle's —");
  console.log("in that case run build:plesk, which builds against this host instead.");
}

/**
 * How much memory this host will let the build use, and what to tell Next.js.
 *
 * This is the failure that produces "The build script failed with exit code 1" and nothing else: on
 * a VPS with 1–2 GB, Node's default heap for the build process is enough to start and not enough to
 * finish, so the kernel kills it. The operator sees exit code 1 and no message, because the process
 * that would have printed one was the process that died.
 *
 * Measuring it here means the error can name the number, and a small host can be told to build in a
 * mode that fits: one worker, no per-page static generation in parallel, worker threads off.
 */
function hostMemory() {
  const total = Math.round(os.totalmem() / (1024 * 1024));
  let available = total;
  try {
    // Linux reports what is actually free (MemAvailable); os.freemem() counts page cache as used and
    // would report a 2 GB host as having 40 MB, which is not what the build is limited by.
    const info = fs.readFileSync("/proc/meminfo", "utf8");
    const match = /MemAvailable:\s+(\d+) kB/.exec(info);
    if (match) available = Math.round(Number(match[1]) / 1024);
  } catch { /* not Linux, or no procfs: fall back to total */ }
  return { total, available };
}

/**
 * The heap Next.js is allowed. Half of what is free, floored at 768 MB (below that the compiler
 * cannot finish at all) and capped at 4 GB (above that it only adds GC pauses).
 */
function buildHeapMb() {
  const { available } = hostMemory();
  return Math.max(768, Math.min(4096, Math.floor(available / 2)));
}

function buildEnvironment(wasmDirectory) {
  const heap = buildHeapMb();
  const { total } = hostMemory();
  const lowMemory = total < 2048 || heap < 1536;
  return {
    env: {
      NEXT_TEST_WASM: "1",
      NEXT_TEST_WASM_DIR: wasmDirectory,
      XDG_CACHE_HOME: path.join(APP_ROOT, ".next", "cache"),
      // Next respects NODE_OPTIONS when it spawns its own compiler processes.
      NODE_OPTIONS: `--max-old-space-size=${heap}`,
      NOMREH_BUILD_HEAP_MB: String(heap),
      // Set only on a small host: fewer parallel workers is slower but fits.
      ...(lowMemory ? { NOMREH_BUILD_LOW_MEMORY: "1", NEXT_PRIVATE_WORKER_THREADS: "0" } : {}),
    },
    heap,
    total,
    lowMemory,
  };
}

async function build() {
  progressStartedAt = Date.now();
  progressEnabled = true;
  let staticStash = null;
  let routeStash = null;
  try {
    console.log("Nomreh Passenger-aware launcher is active for this build.");
    progress("Checking or installing the private Node 22 runtime");
    const runtime = await ensureRuntime();
    progress("Installing application dependencies");
    installDependencies(runtime);
    console.log("Building Nomreh with Node 22…");
    progress("Building the Nomreh production application with Next.js");
    // Plesk's legacy libc cannot load Next's native SWC packages. Force the
    // exact vendored WASM package in the parent and every child. NEXT_TEST_WASM_DIR
    // makes Next import its wasm.js directly instead of downloading it from npm.
    const wasmDirectory = path.join(APP_ROOT, "node_modules", "@next", "swc-wasm-nodejs");
    if (!fs.existsSync(path.join(wasmDirectory, "wasm.js"))) throw new Error("The pinned local Next.js WASM compiler is missing.");
    // Next refuses an existing public/_next directory. Move only Nomreh's
    // generated public directory aside, then restore it for the guarded sync.
    routeStash = stashObsoleteRouteConflicts();
    staticStash = stashPublicStaticForBuild();
    const buildEnv = buildEnvironment(wasmDirectory);
    console.log(`Host memory: ${buildEnv.total} MB total, heap cap for this build: ${buildEnv.heap} MB${buildEnv.lowMemory ? " (low-memory mode: one worker, no parallel page builds)" : ""}.`);
    progress(`Building with a ${buildEnv.heap} MB heap`);
    /*
     * The two build steps around `next build` are run explicitly, not left to npm's pre/post hooks.
     *
     * `.npmrc` in this repository sets `ignore-scripts=true`, which is right for package lifecycle
     * scripts on a shared host — and it also switches off `prebuild` and `postbuild`. The result is
     * a build that succeeds and a server that cannot open a single PDF: `postbuild` is what copies
     * `pdf.worker.mjs`, `cmaps/` and `standard_fonts/` into `.next/standalone`, and without it
     * pdf.js fails at runtime with "Setting up fake worker failed" on every upload. That exact
     * failure shipped once already.
     */
    runRuntimeNode(runtime, ["scripts/stash-public-next.cjs"], buildEnv.env);
    /*
     * `build:source`, not `build`.
     *
     * `build` is deliberately a no-op now (scripts/build-noop.cjs): Plesk runs it by itself on every
     * Enable/Restart, and a real compile there is what died with "The build script failed with exit
     * code 1" on a host with too little memory. The compiling script therefore has its own name, and
     * this route — the one that means "I want to compile here" — calls it explicitly.
     */
    runRuntimeNpm(runtime, ["run", "build:source"], buildEnv.env);
    runRuntimeNode(runtime, ["scripts/standalone-assets.cjs"], buildEnv.env);
    if (!fs.existsSync(path.join(APP_ROOT, ".next", "BUILD_ID"))) throw new Error("The production build did not create .next/BUILD_ID; nothing was compacted.");
    restorePublicStaticAfterBuild(staticStash, true);
    progress("Publishing Next.js static assets for nginx");
    syncPublicStatic();
    progress("Removing development-only packages and regenerable build caches");
    compactProduction(runtime);
    progress("Testing SQLite and canvas with the production runtime");
    smokeRuntime(runtime);
    discardPublicStaticBackup(staticStash);
    console.log(`Nomreh production build is ready with the domain-local Node ${NODE_VERSION} (${runtime.kind}).`);
    progress("Nomreh production build is ready", "READY");
    try { fs.unlinkSync(PROGRESS_FILE); } catch { /* The successful build is already complete. */ }
  } catch (error) {
    try { restorePublicStaticAfterBuild(staticStash); } catch (restoreError) { console.error(`The previous public static assets could not be restored: ${restoreError.message}`); }
    try { restoreObsoleteRouteConflicts(routeStash); } catch (restoreError) { console.error(`The previous route source could not be restored: ${restoreError.message}`); }
    /*
     * A build failure on a shared host is usually one of three things, and the raw message names
     * none of them: the kernel killed the compiler for memory, npm could not reach the registry, or
     * the compiler rejected the source. The first is by far the most common, and its only symptom is
     * "exited with status 1" — so the failure is annotated with what this host has and which of the
     * three it looks like.
     */
    const memory = hostMemory();
    const message = error instanceof Error ? error.message : String(error);
    const looksLikeMemory = /status (137|143)|heap out of memory|Killed|SIGKILL|JavaScript heap/i.test(message);
    const looksLikeNetwork = /EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENOTFOUND|network|403 Forbidden|429 Too Many/i.test(message);
    let advice = "";
    if (looksLikeMemory) {
      advice = `This looks like the build running out of memory: this host reports ${memory.total} MB total and ${memory.available} MB available, and the build was given a ${buildHeapMb()} MB heap. Close anything else using memory, add swap, or build on a bigger machine and upload the prebuilt bundle (npm run prepare:plesk on the host afterwards needs no build at all).`;
    } else if (looksLikeNetwork) {
      advice = "This looks like npm not reaching the package registry. Check that the host can reach registry.npmjs.org (or the mirror in .npmrc), then run the build again.";
    }
    progress(advice ? `${message} — ${advice}` : message, "FAILED");
    if (advice) {
      console.error("");
      console.error(advice);
      console.error("");
    }
    throw error;
  } finally {
    progressEnabled = false;
  }
}

async function setup() {
  const runtime = await ensureRuntime();
  installDependencies(runtime);
  smokeRuntime(runtime);
  console.log(`Nomreh dependencies are ready with the domain-local Node ${NODE_VERSION} (${runtime.kind}).`);
}

function passengerLaunchArguments(serverFile) {
  const passengerActive = Boolean(global.PhusionPassenger || process.env.PASSENGER_SPAWN_WORK_DIR);
  if (!passengerActive) return [serverFile];

  // Passenger loads server.js through its own node-loader.js. That loader
  // patches http.Server.listen and performs the startup handshake. A directly
  // spawned Node 22 child would bypass it and listen on the wrong port while
  // Passenger remains in starting/idle. Re-enter the same trusted loader in
  // the delegated runtime; its args.json still points to this server.js, which
  // then takes the Node >= 22 branch without another delegation.
  const mainFile = require.main && require.main.filename ? path.resolve(require.main.filename) : "";
  if (mainFile && mainFile !== path.resolve(serverFile) && /passenger|node-loader/i.test(mainFile) && fs.existsSync(mainFile)) {
    console.log("Delegating Nomreh's Passenger startup handshake to the Node 22 runtime.");
    return [mainFile];
  }
  throw new Error("Nomreh could not identify Passenger's application loader for the Node 22 delegation. The application was not started outside Passenger's startup handshake.");
}

function launchServer() {
  const runtime = readActiveRuntime();
  if (!runtime) {
    throw new Error("Nomreh's domain-local Node 22 runtime is not ready. Run the build:plesk script once before enabling Node.js.");
  }
  const serverFile = path.join(APP_ROOT, "server.js");
  const child = spawn(runtime.nodeBinary, passengerLaunchArguments(serverFile), {
    cwd: APP_ROOT,
    env: { ...process.env, NOMREH_NODE22_DELEGATED: "1" },
    stdio: "inherit",
  });
  let stopping = false;
  const forward = (signal) => {
    if (stopping) return;
    stopping = true;
    child.kill(signal);
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    timer.unref();
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  child.on("error", (error) => {
    console.error(`Nomreh's Node 22 process could not start: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) console.error(`Nomreh's Node 22 process stopped with ${signal}.`);
    process.exitCode = code === null ? 1 : code;
  });
}

async function main() {
  const command = process.argv[2] || "setup";
  if (command === "build") await build();
  else if (command === "prepare") await prepare();
  else if (command === "setup") await setup();
  else if (command === "compact") {
    const runtime = await ensureRuntime();
    compactProduction(runtime);
    smokeRuntime(runtime);
  } else if (command === "status") {
    const runtime = readActiveRuntime();
    if (!runtime) throw new Error("The domain-local Node 22 runtime is not ready.");
    console.log(`Nomreh uses ${NODE_TAG} (${runtime.kind}) at ${runtime.nodeBinary}`);
  } else throw new Error(`Unknown Plesk runtime command: ${command}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

module.exports = { build, prepare, nativeRequirements, discardPublicStaticBackup, ensureRuntime, launchServer, passengerLaunchArguments, probeNode, readActiveRuntime, restoreObsoleteRouteConflicts, restorePublicStaticAfterBuild, smokeRuntime, stashObsoleteRouteConflicts, stashPublicStaticForBuild, syncPublicStatic };
