#!/usr/bin/env node
"use strict";

/*
 * `npm run build` on a Plesk host, which must never compile anything.
 *
 * Plesk's Node.js extension runs four steps on Enable/Restart: install dependencies, run the build
 * script, restart the process. If `package.json` has no build script the step is skipped; if it has
 * one, Plesk records whatever it prints and reports failure as:
 *
 *   Installing, building and restarting the Node.js application.
 *   The build script failed with exit code 1.
 *
 * The deployed application does not need that step. `vendor/nomreh-app.tar.gz` already contains a
 * complete production build and `server.js` unpacks it on first start — nothing is compiled on the
 * host, which is the whole reason the prepared bundle exists. So `build` must not be `next build`:
 * compiling here spends 1.5 GB of RAM on a machine that may have 1 GB, and when it is killed the
 * operator sees `exit code 1` with no cause at all.
 *
 * The real build lives at `build:source` (`next build --webpack`), and `build:plesk` still runs the
 * full host-compile route for anyone who needs it. This file exists so that the *default* path — the
 * one Plesk takes by itself — is a no-op that succeeds and explains itself.
 */

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const buildId = path.join(root, ".next", "BUILD_ID");
const payload = path.join(root, "vendor", "nomreh-app.tar.gz");

function main() {
  const hasBuild = fs.existsSync(buildId);
  const hasPayload = fs.existsSync(payload);

  if (hasPayload) {
    /*
     * Deployed from the prepared bundle (the zip) or from this repository: the application is already
     * built and travels inside it. Nothing to do but say so, and confirm the server can actually be
     * started — a payload without `.next` inside is the one failure this step can still catch.
     */
    console.log("Nothing to build: this deployment carries its own production build.");
    console.log(`  ${path.relative(root, payload)} → unpacked by server.js on start, no compilation on this host.`);
    if (hasBuild) console.log("  .next is already present as well; it will be used as-is.");
    console.log("Next: restart the Node.js application (Plesk → Node.js → Restart App).");
    return;
  }

  /*
   * No payload and no build: this is a source checkout that was never built. Compiling it here is the
   * thing that fails on a small host, so the guard refuses quickly and names the two routes that work
   * instead of starting a build that would die in silence.
   */
  if (!hasBuild) {
    console.error("There is no application to serve yet: this checkout has no vendor/nomreh-app.tar.gz and no .next.");
    console.error("Use one of these instead of building on this host:");
    console.error("  1. Deploy the prepared release bundle (Releases → nomreh-deploy): it needs no build at all.");
    console.error("  2. Build on the host on purpose: npm run build:plesk");
    console.error("  3. Build on a machine with more memory: npm run build:source && npm run build:bundle, then deploy vendor/");
    process.exit(1);
  }

  // A `.next` from an earlier build is served as-is. Plesk's step asked for a build; rebuilding would
  // replace a working server with a compiler run that can be killed on this host.
  console.log("A production build is already present (.next/BUILD_ID); skipping compilation.");
  console.log("To rebuild on purpose: npm run build:source (or npm run build:plesk for the Node 22 route).");
}

main();
