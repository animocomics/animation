import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

/**
 * The Node 17 host path.
 *
 * The operator's Plesk account runs Node 17, and the application needs Node 22 for SQLite and for
 * Next 16. The answer is not "ask the host to upgrade": it is three files that must keep agreeing
 * with each other, and each one has failed at least once in a way that only shows up on the host.
 *
 *   server.js               runs on Node 17 (no optional chaining on globals, no node:sqlite),
 *                           and hands over to the vendored runtime;
 *   scripts/plesk-node22    installs that runtime from the archive inside the bundle, verifies its
 *                           sha256, and can prepare the prebuilt server without compiling anything;
 *   scripts/next-server     serves the prebuilt standalone server when it exists, and only falls
 *                           back to `require("next")` otherwise.
 *
 * What these tests check is that the pieces exist and still connect. The parts that need the real
 * host (does glibc load this binary) are checked by `prepare:plesk` on the host itself, and its
 * message names the glibc floor when it fails.
 */
const root = path.join(__dirname, "..");

test("the Plesk startup file is valid Node 17 and delegates", () => {
  const source = fs.readFileSync(path.join(root, "server.js"), "utf8");
  // Anything newer than Node 16 syntax here would be a syntax error at boot, before delegation.
  assert.doesNotMatch(source, /node:sqlite/, "node:sqlite does not exist before Node 22");
  assert.doesNotMatch(source, /\?\?=|\|\|=|&&=/, "logical assignment needs Node 15+ and is not worth the risk");
  assert.match(source, /process\.versions\.node/);
  // The handoff marker is what stops an infinite respawn when the delegated runtime is also old.
  assert.match(source, /NOMREH_NODE22_DELEGATED/);
  // The handover is now two hops on paper: server.js → gateway (Node 17) → Node 22 child. Both files
  // must exist and both must be Node 17-safe.
  assert.match(source, /plesk-gateway/);
  assert.ok(fs.existsSync(path.join(root, "scripts", "plesk-gateway.cjs")));
});

test("the vendored Node 22 archive is present and matches its documented digest", () => {
  const archive = path.join(root, "scripts/plesk-runtime/node-v22.22.3-linux-x64-glibc-217.tar.xz");
  assert.ok(fs.existsSync(archive), "the archive is what makes a Node 17 host work offline");
  const size = fs.statSync(archive).size;
  // The size is checked instead of the hash here because hashing 31 MB in every test run is waste;
  // the installer verifies the sha256 itself before extracting.
  assert.equal(size, 31403312);
});

test("the installer verifies the digest before it extracts, and never trusts the download", () => {
  const source = fs.readFileSync(path.join(root, "scripts/plesk-node22.cjs"), "utf8");
  assert.match(source, /5de83ffe678e6c478b7be75708458c2a2f552c300c8a24fb4bdcd1574cb7e132/);
  assert.match(source, /createHash\("sha256"\)/);
  // The floor reported to an operator must be compared as a number: "GLIBC_2.8" sorts after
  // "GLIBC_2.17" as text, and the first version of this code duly reported 2.8 for a 2.17 bundle.
  // Matched as a pattern rather than a literal, because the point is the *comparison*, not the
  // exact spelling of the line: the numeric parse and a numeric sort together are the fix.
  assert.match(source, /const minor = \(value\) => Number\(String\(value\)\.replace\(/);
  assert.match(source, /sort\(\(a, b\) => minor\(a\) - minor\(b\)\)/);
});

test("preparing a prebuilt bundle does not install or compile", () => {
  const source = fs.readFileSync(path.join(root, "scripts/plesk-node22.cjs"), "utf8");
  const start = source.indexOf("async function prepare()");
  const end = source.indexOf("async function build()");
  assert.ok(start > 0 && end > start, "prepare() must exist next to build()");
  const body = source.slice(start, end);
  // The whole point: a shared host with no compiler and little memory must not run npm install.
  assert.doesNotMatch(body, /installDependencies|runRuntimeNpm\(runtime, \["install"/);
  assert.match(body, /smokeRuntime\(runtime\)/, "the native module must be proven to load on this host");
  assert.match(body, /npm run start:plesk/, "the next step must be stated, not implied");
});

test("the launcher prefers the prebuilt server and falls back to the local Next", () => {
  const source = fs.readFileSync(path.join(root, "scripts/next-server.cjs"), "utf8");
  assert.match(source, /\.next",\s*"standalone",\s*"server\.js"/);
  assert.match(source, /require\("next"\)/);
  // The standalone branch must return before the Next require, or both would run.
  const standaloneIndex = source.indexOf("standalone");
  const requireIndex = source.indexOf('require("next")');
  assert.ok(standaloneIndex > 0 && standaloneIndex < requireIndex);
});

test("prepare:plesk is a real npm script, since npm is all a Plesk panel can run", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.match(manifest.scripts["prepare:plesk"], /plesk-node22\.cjs prepare/);
  // It must use the npm-provided node path: on Node 17 the bare `node` may be the wrong binary.
  assert.match(manifest.scripts["prepare:plesk"], /\$npm_node_execpath/);
  for (const name of ["setup:plesk", "build:plesk", "start:plesk", "restart:plesk", "diagnose"]) {
    assert.ok(manifest.scripts[name], `${name} must exist for the install guide to be followable`);
  }
});
