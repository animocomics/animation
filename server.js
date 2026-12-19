"use strict";

/*
 * The Plesk startup file — the one Plesk points at in Node.js → Application startup file.
 *
 * Two jobs, in this order:
 *
 *   1. A fresh deployment has nothing to run yet. The application and the runtime arrive compressed
 *      inside the repository, because Plesk's Git deployment copies files and runs no commands, and
 *      `node_modules`/`.next` are never in a repository. scripts/plesk-bootstrap.cjs unpacks both,
 *      once, and then serves. Without this step the startup file would fail instantly and nginx would
 *      show the subscription's default page instead of an error worth reading.
 *
 *   2. Afterwards, hand over to whatever already works: Passenger's loader re-entered with the
 *      bundled Node 22 (scripts/plesk-node22.cjs — the path proven on Plesk), or the prebuilt server.
 *
 * This file must stay Node 17-compatible, because on Plesk it is parsed by the host's own `node`
 * before anything newer exists.
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname);
const bootstrap = path.join(root, "scripts", "plesk-bootstrap.cjs");
const payload = path.join(root, "vendor", "nomreh-app.tar.gz");


function meetsPdfJsNodeFloor() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

/*
 * The Passenger entry point.
 *
 * Next.js 16 cannot run on Node 17, and Passenger starts this file with the subscription's Node. So
 * the process Passenger talks to must be something Node 17 *can* run: scripts/plesk-gateway.cjs. It
 * unpacks the application and the bundled Node 22 on first run, starts the real server on loopback,
 * and forwards to it over the socket Passenger patched into this process.
 *
 * The alternative — trying to run Next here — produces exactly what the operator saw: Passenger
 * reports "Starting" forever and nginx answers 500, because Node 17 cannot parse the application and
 * because a spawned child never performs Passenger's handshake.
 */
if (process.env.NOMREH_NODE22_DELEGATED === "1" && !meetsPdfJsNodeFloor()) {
  // The handover promised the current runtime and did not get it. Without this guard the two entry
  // points can respawn each other forever, which reads as "the app never starts" in the panel.
  console.error(`Nomreh requires its Node 22.13+ runtime for PDF.js, but this process is ${process.version}.`);
  process.exit(1);
}
const gateway = path.join(root, "scripts", "plesk-gateway.cjs");
if (fs.existsSync(gateway)) {
  require(gateway);
} else if (fs.existsSync(bootstrap)) {
  // An older layout without the gateway: unpack and serve in-process where possible.
  require(bootstrap).run();
} else {
  if (meetsPdfJsNodeFloor()) require("./scripts/next-server.cjs");
  else {
    console.error(`Nomreh needs scripts/plesk-gateway.cjs or Node 22.13+ for PDF.js; this deployment is incomplete (${process.version}).`);
    process.exit(1);
  }
}
