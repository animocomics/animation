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
const builtHere = fs.existsSync(path.join(root, ".next", "BUILD_ID"));

/**
 * Serve, having first made sure the application exists.
 *
 * The order matters: the old code asked Passenger's loader to take over and only then failed on a
 * missing application, which is the wrong order to fail in — Passenger reports the failure as a
 * startup timeout, and the operator sees a default page rather than "the payload was not unpacked".
 */
if (!builtHere && fs.existsSync(payload) && fs.existsSync(bootstrap)) {
  const { run } = require(bootstrap);
  run();
} else {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) {
    require("./scripts/next-server.cjs");
  } else if (process.env.NOMREH_NODE22_DELEGATED === "1") {
    console.error(`Nomreh requires its Node 22 runtime, but the delegated process is still ${process.version}.`);
    process.exit(1);
  } else {
    require("./scripts/plesk-node22.cjs").launchServer();
  }
}
