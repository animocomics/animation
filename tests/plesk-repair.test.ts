import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

/**
 * The two commands an operator runs from Plesk's Node.js terminal.
 *
 *   npm run diagnose      says what is wrong, changes nothing
 *   npm run repair:plesk  fixes what it can, then proves the server answers /health
 *
 * Both must run on Node 17 — that is the node the panel's terminal provides — and both must be
 * readable as-is when pasted into a support conversation: no secrets, no stack traces, one line per
 * finding, and a verdict at the end.
 */
const root = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("both commands exist as npm scripts that work without a terminal-emulator argument", () => {
  const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
  assert.match(scripts["repair:plesk"], /scripts\/plesk-repair\.cjs/);
  assert.match(scripts["doctor:plesk"], /plesk-diagnose\.cjs/);
  // `$npm_node_execpath` is the node npm itself is running: on Plesk that is 17, and the bare `node`
  // on PATH can be a different binary than the one the panel configured.
  assert.match(scripts["repair:plesk"], /\$npm_node_execpath/);
});

test("diagnose parses on Node 17 and never prints a secret", () => {
  const source = read("scripts/plesk-diagnose.cjs");
  assert.doesNotMatch(source, /node:sqlite|structuredClone|\?\?=|\|\|=|&&=/);
  // The key's length is reported; its value must never be.
  assert.match(source, /NOMREH_SECRET_KEY.*length/);
  assert.doesNotMatch(source, /console\.log\([^)]*NOMREH_SECRET_KEY\)/);
});

test("repair proves the server answers instead of assuming it", () => {
  const source = read("scripts/plesk-repair.cjs");
  assert.match(source, /"\/health"/, "it must ask the server, not just inspect files");
  // It starts the *gateway* with the host's own node, because that is what Passenger starts; the
  // gateway then uses the runtime it installed. Testing the bare server passed while the deployed
  // path failed, which is why the assertion names the gateway.
  assert.match(source, /spawn\(process\.execPath, \[path\.join\(ROOT, "scripts", "plesk-gateway\.cjs"\)\]/);
  assert.match(source, /status === 200/);
  // And when it fails it must hand over the real error rather than a guess.
  assert.match(source, /What it said/);
});

test("repair writes the settings the Next.js server reads, not only the ones Passenger sees", () => {
  const source = read("scripts/plesk-repair.cjs");
  assert.match(source, /\.env\.local/);
  assert.ok(source.includes("NOMREH_DATA_DIR=${merged.NOMREH_DATA_DIR}"), "the data directory must be written to .env.local");
  assert.match(source, /NOMREH_KNOWLEDGE_USERNAME: process\.env\.NOMREH_KNOWLEDGE_USERNAME/);
  assert.match(source, /NOMREH_KNOWLEDGE_PASSWORD: process\.env\.NOMREH_KNOWLEDGE_PASSWORD/);
  assert.match(source, /NOMREH_KNOWLEDGE_PASSWORD=\$\{merged\.NOMREH_KNOWLEDGE_PASSWORD\}/);
  assert.match(source, /process\.env\.NOMREH_ADMIN_USERNAME \|\| env\.NOMREH_ADMIN_USERNAME/);
  assert.match(source, /fs\.chmodSync\(ENV_FILE, 0o600\)/);
  // One default, shared with the bootstrap: an earlier repair invented a second directory and the
  // host ended up with two 30 MB runtimes and two databases.
  assert.match(source, /path\.resolve\(ROOT, "\.\.", "nomreh-data"\)/);
});

test("the runtime goes to the data directory that was chosen, not the default one", () => {
  // Found by running repair for real: the module captured NOMREH_DATA_DIR at require-time, so the
  // 30 MB runtime landed in ../nomreh-data while the settings named a different directory.
  const source = read("scripts/plesk-bootstrap.cjs");
  assert.match(source, /function refreshDataDirectory\(\)/);
  const ensureAt = source.indexOf("function ensureRuntime()");
  const refreshAt = source.indexOf("refreshDataDirectory();", ensureAt);
  assert.ok(refreshAt > ensureAt, "ensureRuntime must re-read the data directory");
});
