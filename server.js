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


/*
 * Always go through the bootstrap, whether or not the application is already unpacked.
 *
 * The version before this branched on `.next` existing and took a different path once it did — which
 * is why the site worked on the first request after a repair and answered 500 on the next restart.
 * The bootstrap is not only an unpacker: it is also the component that knows Passenger replaced
 * `http.Server.listen` in this process, and that the application therefore has to be loaded *here*
 * rather than spawned. Skipping it when files were present skipped the half that matters.
 */
if (fs.existsSync(bootstrap)) {
  require(bootstrap).run();
} else {
  // An installation laid out by hand, without the bootstrap: keep the old, plainer behaviour.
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
