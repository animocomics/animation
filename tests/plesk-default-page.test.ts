import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

/**
 * The failure this file is about: a correct deployment that shows Plesk's default page.
 *
 * Three separate causes produced it, and each one is silent — the panel shows a green deployment and
 * a running application while nginx serves something else:
 *
 *   1. `index.html` in the document root. nginx serves it before proxying to Node, so Plesk's own
 *      placeholder hides a perfectly good application. This was the case on the operator's host.
 *   2. Passenger's handshake. Passenger replaces `http.Server.listen` inside the process it started,
 *      so a `spawn()`ed child listens on a port nginx never proxies to.
 *   3. Nothing unpacked at all, because Git carries neither `node_modules` nor `.next`.
 */
const root = path.join(__dirname, "..");
const require_ = createRequire(__filename);
const bootstrap = require_(path.join(root, "scripts", "plesk-bootstrap.cjs")) as {
  removePlaceholderIndex: () => void;
};
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("Plesk's placeholder index.html is moved aside, and a real one is left alone", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-index-"));
  const placeholder = '<html><head><title>Web Server\'s Default Page</title></head><body>Plesk</body></html>';
  const realIndex = "<html><body>my own landing page</body></html>";

  // The module resolves APP_ROOT from its own location, so this test drives the same code path the
  // host does by copying the script next to a fake application root.
  const fakeRoot = path.join(workspace, "app");
  fs.mkdirSync(path.join(fakeRoot, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(root, "scripts", "plesk-bootstrap.cjs"), path.join(fakeRoot, "scripts", "plesk-bootstrap.cjs"));
  const load = createRequire(path.join(fakeRoot, "scripts", "plesk-bootstrap.cjs"));
  const local = load(path.join(fakeRoot, "scripts", "plesk-bootstrap.cjs")) as { removePlaceholderIndex: () => void };

  fs.writeFileSync(path.join(fakeRoot, "index.html"), placeholder);
  local.removePlaceholderIndex();
  assert.equal(fs.existsSync(path.join(fakeRoot, "index.html")), false, "the placeholder must stop being served");
  assert.ok(fs.existsSync(path.join(fakeRoot, "index.html.plesk-default.bak")), "renamed, not deleted");

  fs.writeFileSync(path.join(fakeRoot, "index.html"), realIndex);
  local.removePlaceholderIndex();
  assert.equal(fs.readFileSync(path.join(fakeRoot, "index.html"), "utf8"), realIndex, "a real page is never touched");

  fs.rmSync(workspace, { recursive: true, force: true });
  void bootstrap;
});

test("under Passenger the application is required in-process, not spawned", () => {
  const source = read("scripts/plesk-bootstrap.cjs");
  const passengerBranch = source.slice(source.indexOf('if (passengerActive()) {\n    /*\n     * Second pass'), source.indexOf("// No Passenger (a `start:plesk` script"));
  assert.match(passengerBranch, /require\("\.\/next-server\.cjs"\)/, "the patched listen must stay in this process");
  assert.doesNotMatch(passengerBranch, /spawn\(/, "a child would listen on a port nginx never proxies to");
});

test("the startup file unpacks before it delegates, so a fresh deployment cannot fail instantly", () => {
  const source = read("server.js");
  const unpack = source.indexOf("plesk-bootstrap");
  const delegate = source.indexOf("plesk-node22");
  assert.ok(unpack > 0 && delegate > unpack, "unpacking must come first");
  // Node 17 has to be able to parse this: it is what Plesk runs before any newer runtime exists.
  assert.doesNotMatch(source, /node:sqlite|\?\?=|\|\|=|&&=/);
});

test("there is a URL only this application can answer, for telling the three failures apart", () => {
  const route = read("app/health/route.ts");
  assert.match(route, /application: "nomreh"/);
  assert.match(route, /status: "ok"/);
  // It must not require a session: a health check that redirects to /login proves nothing.
  assert.doesNotMatch(route, /requireUser|requireWorkspaceUser/);
});

test("the runtime manifest is written, so the installer path does not install a second copy", () => {
  const source = read("scripts/plesk-bootstrap.cjs");
  assert.match(source, /runtime\.json/);
  assert.match(source, /writeRuntimeManifest\(\)/);
});
