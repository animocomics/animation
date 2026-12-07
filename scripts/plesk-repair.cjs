#!/usr/bin/env node
"use strict";

/**
 * One command for the Plesk Node.js terminal, and it fixes what it can instead of describing it.
 *
 *   node scripts/plesk-repair.cjs
 *
 * What it does, in order, each step skipped when it is already true:
 *
 *   1. unpacks the application from vendor/ (nobody has to run npm)
 *   2. unpacks the Node 22 runtime and proves it runs on this host
 *   3. restores public/_next/static, which nginx needs when the document root is public/
 *   4. renames Plesk's placeholder index.html, which nginx serves before proxying to Node
 *   5. creates the data directory outside the application root
 *   6. writes .env.local so the application reads the same settings Passenger does
 *   7. starts the server once on a free port and asks it for /health — the only proof that matters
 *
 * Everything it changes is printed as it happens. It never prints a secret it did not create.
 * Node 17-compatible, because that is what the host's terminal runs.
 */
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const BOOTSTRAP = path.join(ROOT, "scripts", "plesk-bootstrap.cjs");
const ENV_FILE = path.join(ROOT, ".env.local");
const steps = [];

function step(name, detail) {
  steps.push({ name, detail });
  console.log(`  ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(message) {
  console.error(`\nCannot continue: ${message}`);
  process.exit(1);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function dataRoot() {
  if (process.env.NOMREH_DATA_DIR) return path.resolve(process.env.NOMREH_DATA_DIR);
  // A sibling of the application root, never inside it: a deploy replaces the contents of the root.
  return path.resolve(ROOT, "..", `${path.basename(ROOT)}-data`);
}

function readEnvFile() {
  const values = {};
  try {
    for (const raw of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
      const match = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!match) continue;
      values[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* No file yet. */
  }
  return values;
}

async function main() {
  console.log("");
  console.log("Nomreh repair — this host, this directory");
  console.log("========================================");
  console.log(`  directory: ${ROOT}`);
  console.log(`  node:      ${process.version}`);
  console.log("");

  if (!fs.existsSync(BOOTSTRAP)) fail("scripts/plesk-bootstrap.cjs is missing; this is not a Nomreh deployment");
  const bootstrap = require(BOOTSTRAP);

  // --- 1 and 2: the two things that make a host with no npm work.
  const dataDir = dataRoot();
  process.env.NOMREH_DATA_DIR = dataDir;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o755 });
  step("Data directory", dataDir);

  const before = steps.length;
  bootstrap.ensureApplication();
  step("Application", fs.existsSync(path.join(ROOT, ".next", "BUILD_ID")) ? "unpacked and present" : "MISSING");

  const nodeBinary = bootstrap.ensureRuntime();
  const probe = spawnSync(nodeBinary, ["-e", "process.stdout.write(process.version)"], { encoding: "utf8" });
  if (probe.status !== 0) {
    fail(`the Node 22 runtime will not run here (${(probe.stderr || "").split("\n")[0] || "no output"}). `
      + "This host's glibc is probably older than 2.17; run: node scripts/plesk-node22.cjs build");
  }
  step("Node 22 runtime", `${probe.stdout.trim()} at ${nodeBinary}`);
  void before;

  // --- 3 and 4: the two reasons a working app shows the wrong thing.
  const nginxStatic = path.join(ROOT, "public", "_next", "static");
  if (!fs.existsSync(nginxStatic)) {
    bootstrap.ensureApplication({ force: true });
    step("public/_next/static", "restored");
  } else {
    step("public/_next/static", `${fs.readdirSync(nginxStatic).length} entries`);
  }
  bootstrap.removePlaceholderIndex();
  step("index.html", fs.existsSync(path.join(ROOT, "index.html")) ? "kept (it is your own page)" : "no placeholder in the way");

  // --- 5 and 6: settings the application can read on its own.
  const env = readEnvFile();
  const merged = {
    NOMREH_DATA_DIR: dataDir,
    NOMREH_SECRET_KEY: process.env.NOMREH_SECRET_KEY || env.NOMREH_SECRET_KEY || crypto.randomBytes(48).toString("base64"),
    NOMREH_ADMIN_USERNAME: env.NOMREH_ADMIN_USERNAME || process.env.NOMREH_ADMIN_USERNAME || "admin",
    NOMREH_TEACHER_USERNAME: env.NOMREH_TEACHER_USERNAME || process.env.NOMREH_TEACHER_USERNAME || "teacher",
    NOMREH_REVIEWER_USERNAME: env.NOMREH_REVIEWER_USERNAME || process.env.NOMREH_REVIEWER_USERNAME || "knowledge",
  };
  /*
   * Writing .env.local is not cosmetic: the startup file runs under Passenger with the environment
   * Plesk provides, and the Next.js server reads .env.local. When the two disagree, one process knows
   * the data directory and the other does not — a 500 whose message mentions no file at all.
   */
  const body = [
    "# Written by scripts/plesk-repair.cjs. Plesk's environment wins where both are set.",
    `NOMREH_DATA_DIR=${merged.NOMREH_DATA_DIR}`,
    `NOMREH_SECRET_KEY=${merged.NOMREH_SECRET_KEY}`,
    `NOMREH_ADMIN_USERNAME=${merged.NOMREH_ADMIN_USERNAME}`,
    `NOMREH_TEACHER_USERNAME=${merged.NOMREH_TEACHER_USERNAME}`,
    `NOMREH_REVIEWER_USERNAME=${merged.NOMREH_REVIEWER_USERNAME}`,
    "",
  ].join("\n");
  fs.writeFileSync(ENV_FILE, body, { mode: 0o600 });
  step(".env.local", "written (secrets are not printed here)");

  // --- 7: start it and ask it. A repair that cannot prove the server answers is a guess.
  const port = await freePort();
  const child = spawn(nodeBinary, [path.join(ROOT, "scripts", "next-server.cjs")], {
    cwd: ROOT,
    env: { ...process.env, ...merged, NODE_ENV: "production", PORT: String(port), NOMREH_HOST: "127.0.0.1", NOMREH_COOKIE_SECURE: "0", NOMREH_NODE22_DELEGATED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });

  const answer = await new Promise((resolve) => {
    const deadline = Date.now() + 90000;
    const attempt = () => {
      const request = require("node:http").get({ host: "127.0.0.1", port, path: "/health", timeout: 3000 }, (response) => {
        let text = "";
        response.on("data", (chunk) => { text += chunk.toString(); });
        response.on("end", () => resolve({ status: response.statusCode, text }));
      });
      request.on("error", () => (Date.now() > deadline ? resolve({ status: 0, text: output }) : setTimeout(attempt, 700)));
      request.on("timeout", () => request.destroy());
    };
    attempt();
  });

  child.kill("SIGTERM");
  await new Promise((resolve) => child.on("exit", resolve));

  const healthy = answer.status === 200 && String(answer.text).includes("nomreh");
  console.log("");
  if (healthy) {
    step("Self-test", `/health answered 200: ${String(answer.text).trim()}`);
    console.log("");
    console.log("Ready. In Plesk:");
    console.log("  Node.js → Application startup file: server.js");
    console.log("  Node.js → Document root:             <this directory>/public");
    console.log("  Node.js → Application root:          <this directory>");
    console.log("  then Restart App, and open /health in the browser");
    console.log("");
    console.log("Accounts: admin / teacher / knowledge — all with 123456789 on a fresh install.");
    process.exit(0);
  }

  console.log("FAILED: the server did not answer /health.");
  console.log("");
  console.log("What it said:");
  const tail = String(answer.text || output).trim().split("\n").slice(-25).join("\n");
  console.log(tail || "(nothing)");
  console.log("");
  console.log("That message is the actual error. Send it as-is; it names the file that failed.");
  process.exit(1);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
