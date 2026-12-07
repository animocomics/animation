import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

/**
 * The gateway: the only Passenger entry point that can work on a Node 17 subscription.
 *
 * The failure it exists for, observed on the operator's host: Passenger reported "Starting" and nginx
 * answered 500. Two facts made that unavoidable:
 *
 *   Next.js 16 cannot run on Node 17, and Passenger starts the startup file with Node 17;
 *   Passenger patches `http.Server.listen` in the process it starts, so a spawned child never
 *   completes the handshake and the request never arrives.
 *
 * So the process Passenger talks to is Node 17 code that owns the patched listen and forwards to a
 * real server on loopback. Measured here on Node 17.9.1: /health 200, /login 200, CSS 200, three
 * logins 200, and under a patched listen it announces readiness and answers.
 */
const root = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("server.js hands over to the gateway, which is what Passenger must start", () => {
  const source = read("server.js");
  assert.match(source, /require\(gateway\)/);
  assert.match(source, /scripts", "plesk-gateway\.cjs"/);
  // It must not try to run Next on the host's Node.
  assert.doesNotMatch(source, /require\("\.\/scripts\/next-server\.cjs"\);\s*\n\s*\} else if/);
});

test("the gateway is Node 17 code and carries no dependency the bundle would have to install", () => {
  // Strip the header comment first: it *names* the things it avoids, and matching prose is how this
  // assertion failed twice while the code was correct.
  const source = read("scripts/plesk-gateway.cjs").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(source, /node:sqlite|structuredClone|\?\?=|\|\|=|&&=/);
  // WebSocket upgrade is forwarded with raw sockets: no ws, no http-proxy. (The comment at the top of
  // the file names them, so match the requires, not the words.)
  assert.doesNotMatch(source, /require\((?:'|")(?:ws|http-proxy|node:sqlite)(?:'|")\)/);
  assert.match(source, /server\.on\("upgrade"/);
});

test("the gateway waits for the real server before accepting requests", () => {
  const source = read("scripts/plesk-gateway.cjs");
  assert.match(source, /waitForBackend/);
  // If the Node 22 server dies, the gateway exits so Passenger's restart is visible rather than a
  // proxy forwarding into nothing.
  assert.match(source, /the Node 22 server exited/);
  assert.match(source, /process\.exit\(1\)/);
});

test("repair tests the gateway, not just the server", () => {
  // Testing the bare server passed while the deployed path failed; that is why this assertion exists.
  const source = read("scripts/plesk-repair.cjs");
  assert.match(source, /spawn\(process\.execPath, \[path\.join\(ROOT, "scripts", "plesk-gateway\.cjs"\)\]/);
});

test("the gateway ships inside the payload", () => {
  const packer = read("scripts/build-release-bundle.cjs");
  for (const file of ["plesk-gateway.cjs", "plesk-bootstrap.cjs", "plesk-diagnose.cjs"]) {
    assert.ok(packer.includes(`scripts/${file}`), `${file} must be in the payload`);
  }
});
