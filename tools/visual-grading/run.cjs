#!/usr/bin/env node
"use strict";

/* Build the current checkout, start an isolated production server and local model fixture, run the
 * full image → import → teacher confirmation → 3 grades → persisted report test, then clean up. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "../..");
const FIXTURE_DIR = path.join(__dirname, "fixtures");
const STANDIN_SCRIPT = path.join(__dirname, "standin.cjs");
const APP_SCRIPT = path.join(ROOT, ".next", "standalone", "server.js");
const SCENARIO = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));
const DELAY = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: options.env || process.env,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.join(" ")} exited ${result.status ?? result.signal}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("could not reserve a local port"));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function startProcess(label, args, env) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-16000);
    });
  }
  child.on("error", (error) => { output = `${output}\n${error.stack || error.message}`.slice(-16000); });
  return { label, child, get output() { return output; } };
}

async function waitFor(url, processInfo, timeoutMs = 90000) {
  const until = Date.now() + timeoutMs;
  let lastError = "server not ready";
  while (Date.now() < until) {
    if (processInfo.child.exitCode !== null) {
      throw new Error(`${processInfo.label} exited before readiness.\n${processInfo.output}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1800) });
      if (response.ok) return response;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await DELAY(250);
  }
  throw new Error(`${processInfo.label} was not ready at ${url}: ${lastError}\n${processInfo.output}`);
}

async function stopProcess(processInfo) {
  if (!processInfo || processInfo.child.exitCode !== null) return;
  processInfo.child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => processInfo.child.once("exit", resolve)),
    DELAY(4000),
  ]);
  if (processInfo.child.exitCode === null) processInfo.child.kill("SIGKILL");
}

function makePasswords() {
  const fragment = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  return { teacher: `VisualTest-${fragment}`, admin: `AdminTest-${fragment}` };
}

function stashPublicNext() {
  const current = path.join(ROOT, "public", "_next");
  if (!fs.existsSync(current)) return null;
  const stashRoot = path.join(ROOT, ".static-stash");
  fs.mkdirSync(stashRoot, { recursive: true });
  const target = path.join(stashRoot, `_visual-e2e-${process.pid}-${Date.now()}`);
  fs.renameSync(current, target);
  console.log("Stashed generated public/_next briefly so Next.js can rebuild the current source.");
  return target;
}

function buildCurrentCheckout(env) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  console.log("\nBuilding the current checkout (source + standalone assets)…");
  run(process.execPath, [path.join(ROOT, "tools/visual-grading/create-fixtures.cjs")], { env });

  const staticStash = stashPublicNext();
  let staticRefreshed = false;
  try {
    run(npm, ["run", "build:source"], { env });
    run(npm, ["run", "build:assets"], { env });
    // This only synchronizes generated Next.js chunks for the site's static document root.
    require(path.join(ROOT, "scripts/plesk-node22.cjs")).syncPublicStatic(ROOT);
    staticRefreshed = true;
  } finally {
    if (staticStash) {
      const generated = path.join(ROOT, "public", "_next");
      if (staticRefreshed) {
        // The newly synchronized tree supersedes the old generated copy; do not accumulate backups.
        fs.rmSync(staticStash, { recursive: true, force: true });
      } else {
        // A partial build must not replace the old static tree.
        fs.rmSync(generated, { recursive: true, force: true });
        fs.renameSync(staticStash, generated);
      }
    }
  }
  if (!fs.existsSync(APP_SCRIPT)) throw new Error("The production standalone server was not produced by the build.");
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-visual-e2e-"));
  const dataDirectory = path.join(tempRoot, "data");
  const standinLog = path.join(tempRoot, "standin.jsonl");
  const passwords = makePasswords();
  const secret = `visual-e2e-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const [standinPort, appPort] = await Promise.all([freePort(), freePort()]);
  const standinUrl = `http://127.0.0.1:${standinPort}`;
  const appUrl = `http://127.0.0.1:${appPort}`;
  const commonEnv = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    NOMREH_DATA_DIR: dataDirectory,
    NOMREH_SECRET_KEY: secret,
    NOMREH_ADMIN_PASSWORD: passwords.admin,
    NOMREH_TEACHER_PASSWORD: passwords.teacher,
    NOMREH_OUTBOUND_WINDOW_LIMIT: "10000",
  };

  let standin;
  let app;
  let passed = false;
  try {
    buildCurrentCheckout(commonEnv);

    // The import route uses its configured Kaya transport; the grade route's latest local-only
    // stand-in switches just the final model hop. Both point at this loopback-only fixture server.
    run(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), "tools/seed-provider.ts"], {
      env: {
        ...commonEnv,
        SEED_PROVIDER: "kaya",
        SEED_EGRESS_HOST: standinUrl,
      },
    });

    standin = startProcess("visual test model", [STANDIN_SCRIPT], {
      ...commonEnv,
      STANDIN_PORT: String(standinPort),
      STANDIN_LOG: standinLog,
    });
    await waitFor(`${standinUrl}/health`, standin, 15000);
    console.log("Local deterministic model fixture is ready on loopback.");

    app = startProcess("current production app", [APP_SCRIPT], {
      ...commonEnv,
      PORT: String(appPort),
      HOSTNAME: "127.0.0.1",
      NOMREH_GRADE_STANDIN: standinUrl,
    });
    await waitFor(`${appUrl}/health`, app, 90000);
    console.log("Current production app is serving /health.");

    run(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), "tools/visual-grading/e2e.ts"], {
      env: {
        ...commonEnv,
        BASE: appUrl,
        STANDIN_LOG: standinLog,
      },
    });
    passed = true;
  } finally {
    if (!passed) {
      console.error("\n--- Current app server log (diagnostic) ---\n" + (app?.output || "no app log captured"));
      console.error("\n--- Local model stand-in receipt log (diagnostic) ---\n" + (fs.existsSync(standinLog) ? fs.readFileSync(standinLog, "utf8") : "no model calls captured"));
    }
    await stopProcess(app);
    await stopProcess(standin);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    console.log("Isolated test database, uploaded files, session cookies, and stand-in logs were removed.");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
