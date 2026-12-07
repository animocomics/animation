const { createServer } = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

/*
 * Two ways to serve, and which one applies decides whether this host needs a compiler.
 *
 *   prebuilt bundle  `.next/standalone` exists (a release built with NOMREH_DEPLOY_PREPARED=1).
 *                    The standalone server carries its own node_modules, already compiled on a
 *                    machine with glibc 2.17 — so nothing is installed and nothing is built here.
 *                    This is the path for a Plesk account that cannot compile Next.js.
 *
 *   source bundle    no standalone output: `require("next")` from the application root and let
 *                    Next's handler serve the compiled `.next` that shipped with the sources.
 *
 * Both run on the vendored Node 22 that `server.js` hands over to; neither needs Node 22 on the host.
 */
const standaloneServer = path.join(__dirname, "..", ".next", "standalone", "server.js");
if (fs.existsSync(standaloneServer)) {
  // The standalone server reads PORT/HOSTNAME itself and is the same Next runtime, so it is spawned
  // rather than imported: importing it would bind this process to its own module graph and lose the
  // signal handling below.
  const { spawn } = require("node:child_process");
  /*
   * HOSTNAME must be overridden, and this is not cosmetic.
   *
   * Next's standalone server binds to `process.env.HOSTNAME || "0.0.0.0"`. On a Plesk host HOSTNAME is
   * the machine's own name — `lp149.radcom.hosting` here — so the server bound to an address that is
   * neither loopback nor necessarily reachable by nginx's proxy target. The process started cleanly
   * and answered nothing, which is indistinguishable from a crash unless you read the banner.
   */
  const child = spawn(process.execPath, [standaloneServer], {
    cwd: path.dirname(standaloneServer),
    env: { ...process.env, NODE_ENV: "production", HOSTNAME: process.env.NOMREH_HOST || "0.0.0.0" },
    stdio: "inherit",
  });
  const forward = (signal) => {
    child.kill(signal);
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    timer.unref();
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  child.on("exit", (code) => { process.exitCode = code === null ? 1 : code; });
  return;
}

const next = require("next");

// Nomreh's launcher — plain Next.js, one transport, no side systems.
//
// This file used to attach a VNC HTTP channel and a WebSocket bridge, then boot a
// QEMU guest on every start so the AI traffic could leave through a Windows copy
// of Shecan. All of that is gone. What is left is the ordinary Next.js handler,
// which is what a reviewer expects to find behind `server.js`.
//
// Consequence worth stating plainly: a restart can no longer resurrect a tunnel,
// so an outage is always the application or the destination — never a stale guest
// holding a port.

process.env.NODE_ENV = "production";
const port = Number(process.env.PORT) || 3000;
const hostname = process.env.NOMREH_HOST || "0.0.0.0";
const app = next({ dev: false, hostname, port });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  const server = createServer((request, response) => handle(request, response));
  server.listen(port, hostname, () => {
    console.log(`Nomreh is ready on ${hostname}:${port} with ${process.version}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}).catch((error) => {
  console.error("Nomreh failed to start", error);
  process.exit(1);
});
