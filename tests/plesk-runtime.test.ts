import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(__dirname, "..");
const launcherPath = path.join(root, "scripts", "plesk-node22.cjs");
const { discardPublicStaticBackup, passengerLaunchArguments, probeNode, restoreObsoleteRouteConflicts, restorePublicStaticAfterBuild, stashObsoleteRouteConflicts, stashPublicStaticForBuild, syncPublicStatic } = require(launcherPath);

function fakeNode(directory: string, version: string) {
  const binary = path.join(directory, "node");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  return binary;
}

test("Plesk bootstrap pins Node 22 and delegates both build and production startup", () => {
  const launcher = fs.readFileSync(launcherPath, "utf8");
  const cacheWorkflow = fs.readFileSync(path.join(root, ".github", "workflows", "cache-node-runtime.yml"), "utf8");
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const runtimePackage = JSON.parse(fs.readFileSync(path.join(root, "scripts", "plesk-runtime", "package.json"), "utf8"));
  const version = launcher.match(/const NODE_VERSION = "([0-9.]+)"/)?.[1];

  assert.equal(version, "22.22.3");
  assert.equal(runtimePackage.dependencies.node, version);
  assert.equal(packageJson.scripts["build:plesk"], "\"$npm_node_execpath\" scripts/plesk-node22.cjs build");
  /*
   * `build` must not compile. Plesk's Node.js extension runs install → build → restart on every
   * Enable/Restart, and reports a failed build as "Installing, building and restarting the Node.js
   * application. The build script failed with exit code 1." — with no cause. When `build` was
   * `next build --webpack`, that step ran a 1.5 GB compiler on a host that may have 1 GB and was killed
   * by the kernel. The deployed application needs no compile at all: the payload carries the build.
   * The compiling script is `build:source`, and `build:plesk` still compiles on purpose.
   */
  assert.equal(packageJson.scripts.build, "node scripts/build-noop.cjs");
  assert.equal(packageJson.scripts["build:source"], "next build --webpack");
  assert.equal(packageJson.scripts["build:assets"], "node scripts/standalone-assets.cjs");
  assert.equal(packageJson.scripts.prebuild, undefined, "npm lifecycle hooks are disabled by .npmrc; nothing may depend on them");
  assert.equal(packageJson.scripts.postbuild, undefined);
  assert.equal(packageJson.dependencies["better-sqlite3"], undefined);
  assert.match(launcher, /require\("node:sqlite"\)/);
  assert.match(launcher, /safeChildErrorDetails/);
  assert.match(launcher, /stdio: \["inherit", "inherit", "pipe"\]/);
  assert.match(launcher, /NEXT_TEST_WASM: "1"/);
  assert.match(launcher, /"--include=dev",\s*"--omit=optional/);
  assert.match(launcher, /XDG_CACHE_HOME: path\.join\(APP_ROOT, "\.next", "cache"\)/);
  assert.equal(packageJson.dependencies["@napi-rs/canvas-linux-x64-gnu"], "1.2.1");
  assert.equal(packageJson.dependencies.clawpdf, "0.3.2");
  const standaloneAssets = fs.readFileSync(path.join(root, "scripts", "standalone-assets.cjs"), "utf8");
  assert.match(standaloneAssets, /copyClawPdfRuntime/);
  assert.match(standaloneAssets, /assertClawPdfRuntimeAssets/);
  assert.match(standaloneAssets, /proveClawPdfWorks/);
  const releaseBundle = fs.readFileSync(path.join(root, "scripts", "build-release-bundle.cjs"), "utf8");
  const deployZip = fs.readFileSync(path.join(root, "scripts", "build-deploy-zip.cjs"), "utf8");
  const exeProof = fs.readFileSync(path.join(root, "tools", "platform-exe", "prove.cjs"), "utf8");
  assert.match(deployZip, /"\.arena"/, "workspace-local Arena attachments must never ship in a Plesk ZIP");
  for (const source of [releaseBundle, deployZip, exeProof]) {
    assert.match(source, /clawpdf/);
    assert.match(source, /pdfium\.esm\.wasm/);
    assert.match(source, /THIRD_PARTY_NOTICES\.md/);
  }
  assert.match(exeProof, /NOMREH_PDF_RENDER_ENGINE: "pdfium"/);
  assert.equal(packageJson.dependencies.typescript, undefined);
  assert.equal(packageJson.devDependencies["@typescript/typescript-linux-x64"], "7.0.2");
  assert.equal(packageJson.devDependencies["@esbuild/linux-x64"], "0.28.2");
  const compaction = fs.readFileSync(path.join(root, "scripts", "compact-production.cjs"), "utf8");
  assert.match(compaction, /prune", "--omit=dev", "--omit=optional/);
  const nextConfig = fs.readFileSync(path.join(root, "next.config.mjs"), "utf8");
  assert.match(nextConfig, /serverExternalPackages: \[[^\]]*"clawpdf"/);
  assert.match(nextConfig, /webpackBuildWorker: false/);
  assert.equal(fs.existsSync(path.join(root, "next.config.ts")), false);
  assert.match(packageJson.engines.node, />=22\.13\.0/);
  assert.match(server, /meetsPdfJsNodeFloor/);
  // server.js used to call launchServer() directly; it now goes through the gateway, which starts the
  // server on Node 22 and forwards to it. The launcher is still reachable for a manual build layout.
  assert.match(server, /plesk-gateway|plesk-node22/);
  assert.match(launcher, /passengerLaunchArguments\(serverFile\)/);
  assert.match(launcher, /Passenger's application loader/);
  const sha256 = launcher.match(/sha256: "([a-f0-9]{64})"/)?.[1];
  const archiveSize = launcher.match(/size: ([0-9]+)/)?.[1];
  assert.ok(sha256);
  assert.ok(archiveSize);
  assert.match(cacheWorkflow, new RegExp(`NODE_VERSION: ${version}`));
  assert.match(cacheWorkflow, new RegExp(`EXPECTED_SHA256: ${sha256}`));
  assert.match(cacheWorkflow, new RegExp(`EXPECTED_SIZE: ${archiveSize}`));
  /*
   * Three things the host build got wrong, pinned here because each one failed silently:
   *
   *   - `.npmrc` sets `ignore-scripts=true`, so npm's `prebuild`/`postbuild` hooks never run on a
   *     Plesk host. `scripts/standalone-assets.cjs` (and the stash that must precede it) therefore
   *     never executed, so the shipped server had no PDF.js text assets or ClawPDF's PDFium WASM;
   *     PDF uploads failed only after deployment. The build must call the asset step itself.
   *   - the build heap was whatever Node guessed, and a small host was killed with exit code 1 and no
   *     message at all. It is now measured from /proc/meminfo.
   *   - dependencies are installed with `npm ci` when a lockfile exists, so the host builds the tree
   *     that was tested instead of whatever npm resolved that day.
   */
  assert.match(launcher, /runRuntimeNode\(runtime, \["scripts\/standalone-assets\.cjs"\], buildEnv\.env\)/);
  assert.match(launcher, /runRuntimeNode\(runtime, \["scripts\/stash-public-next\.cjs"\], buildEnv\.env\)/);
  assert.match(launcher, /--ignore-scripts=false/);
  assert.match(launcher, /function hostMemory\(/);
  assert.match(launcher, /max-old-space-size=/);
  assert.match(launcher, /NOMREH_BUILD_LOW_MEMORY/);
  assert.match(launcher, /hasLock \? "ci" : "install"/);
  /* The failure annotation is the difference between "exit code 1" and an instruction. */
  assert.match(launcher, /heap out of memory|Killed/);
  assert.match(launcher, /EAI_AGAIN/);
  assert.match(cacheWorkflow, /git push origin HEAD:main/);
  assert.match(launcher, /Using the verified Node runtime archive bundled in the GitHub deployment/);
  assert.match(launcher, /cdn\.npmmirror\.com/);
  assert.match(launcher, /unofficial-builds\.nodejs\.org/);
  assert.match(launcher, /nodejs-unofficial-glibc-217/);
});

test("Node 22 delegation preserves Passenger's loader and direct non-Passenger startup", () => {
  const serverFile = path.join(root, "server.js");
  const environment = { ...process.env };
  delete environment.PASSENGER_SPAWN_WORK_DIR;
  const directSource = `process.stdout.write(JSON.stringify(require(${JSON.stringify(launcherPath)}).passengerLaunchArguments(${JSON.stringify(serverFile)})))`;
  const direct = spawnSync(process.execPath, ["-e", directSource], { encoding: "utf8", env: environment });
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(JSON.parse(direct.stdout), [serverFile]);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-passenger-loader-"));
  try {
    const loader = path.join(directory, "node-loader.js");
    const loaderSource = `global.PhusionPassenger = {}; const { passengerLaunchArguments } = require(${JSON.stringify(launcherPath)}); process.stdout.write(JSON.stringify(passengerLaunchArguments(${JSON.stringify(serverFile)})));`;
    fs.writeFileSync(loader, loaderSource);
    const delegated = spawnSync(process.execPath, [loader], { encoding: "utf8", env: environment });
    assert.equal(delegated.status, 0, delegated.stderr);
    const output = delegated.stdout.trim().split(/\r?\n/).pop() || "";
    assert.deepEqual(JSON.parse(output), [loader]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Plesk build publishes only generated Next.js assets for nginx and preserves other public files", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-public-static-"));
  try {
    const sourceChunks = path.join(directory, ".next", "static", "chunks");
    const target = path.join(directory, "public", "_next", "static");
    fs.mkdirSync(sourceChunks, { recursive: true });
    fs.mkdirSync(path.join(target, "chunks"), { recursive: true });
    fs.writeFileSync(path.join(directory, ".next", "BUILD_ID"), "test-build");
    fs.writeFileSync(path.join(sourceChunks, "app.js"), "new-assets");
    fs.writeFileSync(path.join(target, "chunks", "stale.js"), "stale-assets");
    fs.writeFileSync(path.join(directory, "public", "nomreh-mark.svg"), "preserved");
    fs.writeFileSync(path.join(directory, "public", "_next", "keep.txt"), "preserved");

    assert.equal(syncPublicStatic(directory), target);
    assert.equal(fs.readFileSync(path.join(target, "chunks", "app.js"), "utf8"), "new-assets");
    assert.equal(fs.existsSync(path.join(target, "chunks", "stale.js")), false);
    assert.equal(fs.readFileSync(path.join(directory, "public", "nomreh-mark.svg"), "utf8"), "preserved");
    assert.equal(fs.readFileSync(path.join(directory, "public", "_next", "keep.txt"), "utf8"), "preserved");

    fs.writeFileSync(path.join(sourceChunks, "app.js"), "next-build");
    syncPublicStatic(directory);
    assert.equal(fs.readFileSync(path.join(target, "chunks", "app.js"), "utf8"), "next-build");
    assert.equal(fs.readdirSync(path.join(directory, "public", "_next")).some((entry) => entry.startsWith(".static-")), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Plesk build preserves an extraction-retained obsolete route without a parallel-page conflict", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-route-stash-"));
  try {
    const obsolete = path.join(directory, "app", "(workspace)", "admin", "page.tsx");
    const replacement = path.join(directory, "app", "admin", "page.tsx");
    fs.mkdirSync(path.dirname(obsolete), { recursive: true });
    fs.mkdirSync(path.dirname(replacement), { recursive: true });
    fs.writeFileSync(obsolete, "old-route");
    fs.writeFileSync(replacement, "new-route");
    const stash = stashObsoleteRouteConflicts(directory);
    assert.equal(fs.existsSync(obsolete), false);
    assert.equal(fs.readFileSync(`${obsolete}.nomreh-obsolete`, "utf8"), "old-route");
    restoreObsoleteRouteConflicts(stash);
    assert.equal(fs.readFileSync(obsolete, "utf8"), "old-route");
    assert.equal(fs.existsSync(`${obsolete}.nomreh-obsolete`), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Plesk build stashes public Next assets for conflict-free builds and safe rollback", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-public-build-stash-"));
  try {
    const publicNext = path.join(directory, "public", "_next");
    const oldStatic = path.join(publicNext, "static", "chunks");
    const newSource = path.join(directory, ".next", "static", "chunks");
    fs.mkdirSync(oldStatic, { recursive: true });
    fs.mkdirSync(newSource, { recursive: true });
    fs.writeFileSync(path.join(directory, ".next", "BUILD_ID"), "new-build");
    fs.writeFileSync(path.join(oldStatic, "old.js"), "old-assets");
    fs.writeFileSync(path.join(publicNext, "keep.txt"), "preserved-public-entry");
    fs.writeFileSync(path.join(newSource, "new.js"), "new-assets");

    const rollback = stashPublicStaticForBuild(directory);
    assert.equal(fs.existsSync(publicNext), false);
    fs.mkdirSync(path.join(publicNext, "static"), { recursive: true });
    fs.writeFileSync(path.join(publicNext, "static", "incomplete.js"), "incomplete");
    restorePublicStaticAfterBuild(rollback);
    assert.equal(fs.readFileSync(path.join(oldStatic, "old.js"), "utf8"), "old-assets");
    assert.equal(fs.existsSync(path.join(publicNext, "static", "incomplete.js")), false);
    assert.equal(fs.readFileSync(path.join(publicNext, "keep.txt"), "utf8"), "preserved-public-entry");

    const successful = stashPublicStaticForBuild(directory);
    restorePublicStaticAfterBuild(successful, true);
    syncPublicStatic(directory);
    assert.equal(fs.readFileSync(path.join(publicNext, "static", "chunks", "new.js"), "utf8"), "new-assets");
    assert.equal(fs.existsSync(path.join(publicNext, "static", "chunks", "old.js")), false);
    assert.equal(fs.readFileSync(path.join(publicNext, "keep.txt"), "utf8"), "preserved-public-entry");
    discardPublicStaticBackup(successful);
    assert.equal(fs.existsSync(successful.backup), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Plesk disk report is read-only and separately reports Git, application and upload usage", () => {
  const report = fs.readFileSync(path.join(root, "scripts", "plesk-space.cjs"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  assert.equal(packageJson.scripts["space:plesk"], "\"$npm_node_execpath\" scripts/plesk-space.cjs");
  assert.match(report, /Git history \(\.git\)/);
  assert.match(report, /Teacher uploads/);
  assert.match(report, /Report complete\. No files were changed or deleted\./);
  assert.doesNotMatch(report, /\b(?:rmSync|unlinkSync|writeFileSync|mkdirSync|renameSync)\s*\(/);
});

test("runtime probe accepts the pinned binary and rejects an incompatible one", { skip: process.platform === "win32" }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-node-probe-"));
  try {
    assert.deepEqual(probeNode(fakeNode(directory, "v22.22.3")).ok, true);
    const incompatible = path.join(directory, "incompatible");
    fs.mkdirSync(incompatible, { recursive: true });
    assert.equal(probeNode(fakeNode(incompatible, "v17.9.1")).ok, false);
    assert.equal(probeNode(path.join(directory, "missing-node")).ok, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("active runtime manifest is read from the persistent data directory", { skip: process.platform === "win32" }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-runtime-manifest-"));
  try {
    const dataDirectory = path.join(directory, "data");
    const runtimeDirectory = path.join(dataDirectory, "runtime");
    fakeNode(path.join(runtimeDirectory, "node", "bin"), "v22.22.3");
    fs.writeFileSync(path.join(runtimeDirectory, "runtime.json"), JSON.stringify({ nodeVersion: "22.22.3", kind: "test-runtime" }));
    const source = `process.stdout.write(JSON.stringify(require(${JSON.stringify(launcherPath)}).readActiveRuntime()))`;
    const result = spawnSync(process.execPath, ["-e", source], {
      encoding: "utf8",
      env: { ...process.env, NOMREH_DATA_DIR: dataDirectory },
    });
    assert.equal(result.status, 0, result.stderr);
    const runtime = JSON.parse(result.stdout);
    assert.equal(runtime.kind, "test-runtime");
    assert.equal(runtime.nodeBinary, path.join(runtimeDirectory, "node", "bin", "node"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Node 22 bootstrap never depends on GitHub, so a Node 17 host can still build", () => {
  const launcher = fs.readFileSync(launcherPath, "utf8");

  // The bypass must be reachable from an older host: server.js delegates unless
  // the runtime meets pdfjs-dist's Node 22.13+ floor, and the launcher is plain CJS.
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.match(server, /meetsPdfJsNodeFloor/);
  assert.match(server, /require\("\.\/scripts\/plesk-node22\.cjs"\)\.launchServer\(\)|plesk-gateway/);
  assert.doesNotMatch(launcher, /^import /m, "the launcher must stay require()-only for old Node");

  // Primary install path is the pinned npm package, which uses the npm
  // registry, not github.com or codeload.github.com.
  assert.match(launcher, /BOOTSTRAP_PACKAGE = path\.join\(__dirname, "plesk-runtime"\)/);
  assert.match(launcher, /"ci", "--ignore-scripts=false"/);

  // The glibc-2.17 fallback may use mirrors, but must carry a pinned SHA-256.
  const legacy = launcher.slice(launcher.indexOf("const LEGACY_NODE"));
  const legacyBlock = legacy.slice(0, legacy.indexOf("};"));
  assert.match(legacyBlock, /sha256: "[a-f0-9]{64}"/);
  const urls = legacyBlock.match(/https:\/\/[^`]+/g) || [];
  assert.ok(urls.length >= 1, "the glibc-2.17 fallback needs at least one HTTPS source");
  for (const url of urls) {
    assert.doesNotMatch(url, /github\.com/, "the Node runtime must not be fetched from GitHub");
    assert.doesNotMatch(url, /codeload\.github\.com/, "the Node runtime must not use codeload");
  }

  // A foreign build must never silently run under the host's old Node.
  assert.match(launcher, /NOMREH_NODE22_DELEGATED/);
  assert.match(server, /requires its Node 22\.13\+ runtime/);
});

test("the glibc report scans shared libraries, not only .node modules", () => {
  /*
   * The operator's host runs glibc 2.17. The report said the bundle needed 2.17, because it only read
   * `*.node` files — while the actual requirement came from
   * `@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7` at GLIBC_2.28. A bundle that cannot start
   * was therefore described as one that can. Two things keep that from returning: this test, and the
   * gate in scripts/build-deploy-zip.cjs that refuses to package a bundle above 2.17.
   */
  const launcher = fs.readFileSync(launcherPath, "utf8");
  const pattern = launcher.match(/const NATIVE_FILE = (\/.+?\/);/)?.[1];
  assert.ok(pattern, "the launcher must define the native-file pattern");
  const re = new RegExp(pattern.slice(1, pattern.lastIndexOf("/")));
  assert.ok(re.test("@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7"), "a .so library must be scanned");
  assert.ok(re.test("@napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node"), "a .node module must be scanned");

  const zipBuilder = fs.readFileSync(path.join(root, "scripts", "build-deploy-zip.cjs"), "utf8");
  assert.match(zipBuilder, /PLESK_GLIBC_FLOOR/);
  assert.match(zipBuilder, /rel\.includes\("\/node_modules\/"\)/);
  assert.match(zipBuilder, /rel\.startsWith\("\.next\/standalone\/node_modules\/"\)/);

  /* If this checkout has a build, the claim is checked against the files themselves. */
  const standalone = path.join(root, ".next", "standalone");
  if (!fs.existsSync(standalone)) return;
  const native: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (/\.(node|so)$|\.so\.\d+$/.test(entry.name)) native.push(absolute);
    }
  };
  walk(standalone);
  for (const file of native) {
    const output = spawnSync("readelf", ["-V", file], { encoding: "utf8" });
    if (output.error) return; // no readelf here
    /* Only two-part versions: `readelf -V` also prints symbolic names such as "GLIBC_2.2.5", and
     * `Number("2.5")` is NaN — the first draft of this test failed on exactly that. */
    const minors = [...new Set((output.stdout || "").match(/GLIBC_2\.\d+(?!\d|\.\d)/g) || [])]
      .map((value) => Number(value.slice(8)))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    const worst = minors[minors.length - 1];
    assert.ok(worst === undefined || worst <= 17, `${path.relative(root, file)} needs GLIBC_2.${worst}; a Plesk host with 2.17 cannot load it`);
  }
});

test("the standalone payload keeps only the licensed lexicon, never local data", () => {
  const { sanitizeStandaloneData } = require(path.join(root, "scripts", "standalone-assets.cjs"));
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-standalone-data-"));
  const standalone = path.join(sandbox, "standalone");
  const sourceLexicon = path.join(sandbox, "source-lexicon");
  const expected = ["fa-words.txt", "dastkhat-words.txt", "README-fa.md", "LICENSE-lilak.txt", "LICENSE-dastkhat.txt"].sort();
  try {
    fs.mkdirSync(path.join(standalone, "data", "lexicon"), { recursive: true });
    fs.mkdirSync(sourceLexicon, { recursive: true });
    fs.writeFileSync(path.join(standalone, "data", "nomreh.db"), "private database");
    fs.writeFileSync(path.join(standalone, "data", "outbound-window.json"), "private runtime state");
    fs.writeFileSync(path.join(standalone, "data", "lexicon", "untracked-custom.txt"), "private custom list");
    for (const name of expected) fs.writeFileSync(path.join(sourceLexicon, name), name);

    sanitizeStandaloneData(standalone, sourceLexicon);
    assert.deepEqual(fs.readdirSync(path.join(standalone, "data")), ["lexicon"]);
    assert.deepEqual(fs.readdirSync(path.join(standalone, "data", "lexicon")).sort(), expected);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("a deployment whose source is newer than its build says so", () => {
  /*
   * Git deployment copies files and runs no build, so a commit that changes `lib/` without a new
   * `vendor/nomreh-app.tar.gz` deploys successfully and keeps serving the old application. That looks
   * like "the fix did not work" and cost a day once. The payload now carries a digest of the source it
   * was packed from, and the bootstrap compares it with what is on disk.
   */
  const manifest = require(path.join(root, "scripts", "payload-manifest.cjs"));
  const digest = manifest.sourceDigest(root);
  assert.match(digest, /^[a-f0-9]{64}$/, "the digest must be a sha256");

  /* The digest must ignore build output and the payload itself, or every build would change it. */
  const before = digest;
  assert.equal(manifest.sourceDigest(root), before, "the digest must be stable between calls");

  const stalePath = path.join(root, "scripts", "payload-manifest.cjs");
  const launcher = fs.readFileSync(path.join(root, "scripts", "plesk-bootstrap.cjs"), "utf8");
  assert.match(launcher, /reportPayloadFreshness/);
  assert.match(launcher, /NEWER than the application it is serving/);
  const gateway = fs.readFileSync(path.join(root, "scripts", "plesk-gateway.cjs"), "utf8");
  assert.match(gateway, /reportPayloadFreshness/, "the gateway is the path Passenger takes, so it must report too");
  assert.ok(fs.existsSync(stalePath));

  /* A checked-in stamp must describe the sources in the same commit, or the very first deployment of a
   * fresh clone would print a false warning. */
  const stamp = manifest.readManifest(root);
  if (stamp && fs.existsSync(path.join(root, ".next", "BUILD_ID"))) {
    assert.equal(stamp.sourceDigest, digest, "vendor/nomreh-app.json is stale: run npm run build:bundle and commit it");
  }
});

test("Plesk's own build step succeeds in a checkout it has never built", () => {
  /*
   * The exact command Plesk runs, in a tree that has no node_modules and no .next. It must exit 0
   * without loading a single dependency — this script only reads the filesystem — because on the
   * operator's host that step is what produced "exit code 1" and nothing else.
   */
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-plesk-step-"));
  try {
    fs.mkdirSync(path.join(sandbox, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "vendor"), { recursive: true });
    fs.copyFileSync(path.join(root, "scripts", "build-noop.cjs"), path.join(sandbox, "scripts", "build-noop.cjs"));
    // A payload is present but is not a real archive: the step must not try to open it.
    fs.writeFileSync(path.join(sandbox, "vendor", "nomreh-app.tar.gz"), "placeholder");
    const result = spawnSync(process.execPath, [path.join(sandbox, "scripts", "build-noop.cjs")], { encoding: "utf8" });
    assert.equal(result.status, 0, `the no-op build must exit 0, got ${result.status}: ${result.stderr}`);
    assert.match(result.stdout, /Nothing to build/);

    // Without a payload and without a build, it must refuse quickly and name the real routes rather
    // than starting a compiler that would be killed on a small host.
    fs.rmSync(path.join(sandbox, "vendor"), { recursive: true, force: true });
    const refused = spawnSync(process.execPath, [path.join(sandbox, "scripts", "build-noop.cjs")], { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /build:plesk/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
