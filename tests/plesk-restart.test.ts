import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

/**
 * Restarts and redeploys, which is where the one-click path kept breaking.
 *
 * Two failures were found by actually cycling a deployment:
 *
 *   1. The runtime manifest recorded `process.versions.node` — "17.9.1" on Plesk, for a runtime that
 *      ships Node 22. The installer path reads that field, so the second start refused to run while a
 *      perfectly good Node 22 binary sat next to it.
 *   2. The payload stamp alone decided whether to unpack, but Plesk's deployment removes generated
 *      files, so `public/_next/static` could vanish while the stamp still matched — a site with no CSS
 *      and nothing in the logs to say why.
 */
const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "scripts", "plesk-bootstrap.cjs"), "utf8");

test("the runtime manifest names the unpacked runtime, not the host's Node", () => {
  assert.match(source, /spawnSync\(NODE_BIN, \["-e", "process\.stdout\.write\(process\.version\)"\]/, "the version must be asked of the runtime binary");
  assert.match(source, /nodeVersion: unpacked\.trim\(\) \|\| process\.versions\.node/);
  // A manifest written by an older release is repaired in place instead of re-unpacking 30 MB.
  assert.match(source, /recorded !== "v22\.22\.3"\) writeRuntimeManifest\(\)/);
});

test("unpacking is re-done when a deploy removes generated files", () => {
  // The three things a working site needs: the build marker, the prebuilt server, nginx's copy.
  assert.match(source, /"\.next", "standalone", "server\.js"/);
  assert.match(source, /"public", "_next", "static"/);
  assert.match(source, /const missing = essentials\.filter/);
  // The stamp must not be trusted on its own any more.
  assert.match(source, /stamp === fingerprint && !missing\.length/);
});

test("every essentials path is checked before the server is started", () => {
  const ensureAt = source.indexOf("function ensureApplication(");
  const checksAt = source.indexOf("const missing = essentials", ensureAt);
  assert.ok(ensureAt > 0 && checksAt > ensureAt, "the check lives in ensureApplication");
  // run() calls ensureApplication before serve(), and both are the only entry points.
  const runAt = source.indexOf("function run()");
  const runBody = source.slice(runAt, source.indexOf("if (require.main === module)"));
  assert.ok(runBody.indexOf("ensureApplication()") < runBody.indexOf("serve(nodeBinary)"), "unpack before serving");
});

