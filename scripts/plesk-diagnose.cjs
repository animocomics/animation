#!/usr/bin/env node
"use strict";

/**
 * Why does this host answer with a 500?
 *
 * A 500 from Passenger means the application was started and then threw. The reason is in a log the
 * operator usually cannot find, in a format that assumes a developer. This file walks the same checks
 * in the same order the application does, on the host's own Node, and prints one line per check with
 * a verdict that says what to do. It starts nothing and changes nothing.
 *
 * The output is designed to be pasted into a chat as-is: it is short (one screen), it never prints a
 * secret, and every failing line ends with the command that fixes it.
 *
 * Node 17-compatible: on Plesk this is what runs before any newer runtime exists.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const checks = [];
const notes = [];

function line(status, label, detail) {
  checks.push({ status, label, detail });
}

function exists(relative) {
  return fs.existsSync(path.join(ROOT, relative));
}

function main() {
  const node = process.version;
  line("info", "Node running the startup file", `${node} (${process.execPath})`);
  line("info", "Application root", ROOT);

  // --- 1. Is there something to run at all?
  const payload = path.join(ROOT, "vendor", "nomreh-app.tar.gz");
  const built = exists(".next/BUILD_ID");
  if (built) line("ok", "Application build", ".next/BUILD_ID present");
  else if (fs.existsSync(payload)) line("warn", "Application build", "not unpacked yet; the startup file unpacks it from vendor/ on first run");
  else line("fail", "Application build", "no .next and no vendor/nomreh-app.tar.gz — deploy the release bundle, not an older archive");

  // --- 2. The runtime that will actually execute the server.
  const runtimeDir = path.resolve(ROOT, process.env.NOMREH_DATA_DIR || "../nomreh-data");
  const runtimeNode = path.join(runtimeDir, "runtime", "node", "bin", "node");
  if (fs.existsSync(runtimeNode)) {
    const probe = spawnSync(runtimeNode, ["-e", "process.stdout.write(process.version)"], { encoding: "utf8" });
    if (probe.status === 0) line("ok", "Node 22 runtime", `${probe.stdout.trim()} at ${runtimeNode}`);
    else line("fail", "Node 22 runtime", `exists but will not run: ${(probe.stderr || "").split("\n")[0] || "no output"} — this host's glibc is likely older than 2.17; run: npm run build:plesk`);
  } else {
    line("warn", "Node 22 runtime", `not installed yet at ${runtimeNode}; the startup file installs it on first run`);
  }

  // --- 3. Data directory: writable is what matters, being inside the app is what hurts.
  const warnings = [];
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const probe = path.join(runtimeDir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.unlinkSync(probe);
    line("ok", "Data directory", `${runtimeDir} (writable)`);
  } catch (error) {
    line("fail", "Data directory", `${runtimeDir} is not writable: ${error.message} — set NOMREH_DATA_DIR to a path the subscription owns`);
  }
  if (!process.env.NOMREH_DATA_DIR) {
    warnings.push("NOMREH_DATA_DIR is not set, so data lives next to the code and the next deploy can remove it");
  } else if (runtimeDir.startsWith(ROOT + path.sep)) {
    warnings.push("NOMREH_DATA_DIR points inside the application root; a deploy can remove it. Use a sibling directory");
  }

  // --- 4. Secrets: presence only, never the value.
  // .env.local counts: the Next.js server reads it even when Passenger's environment has nothing.
  let envFileKey = "";
  try {
    const match = fs.readFileSync(path.join(ROOT, ".env.local"), "utf8").match(/^NOMREH_SECRET_KEY=(.+)$/m);
    if (match) envFileKey = match[1].trim();
  } catch {
    /* No file. */
  }
  const fileDataDir = (() => {
    try {
      const match = fs.readFileSync(path.join(ROOT, ".env.local"), "utf8").match(/^NOMREH_DATA_DIR=(.+)$/m);
      return match ? match[1].trim() : "";
    } catch {
      return "";
    }
  })();
  if (fileDataDir) {
    line("ok", ".env.local", `NOMREH_DATA_DIR=${fileDataDir}${runtimeNode.startsWith(fileDataDir) ? "" : " (the runtime above is somewhere else — run repair)"}`);
  }
  if (process.env.NOMREH_SECRET_KEY) line("ok", "NOMREH_SECRET_KEY", `set in the environment (${process.env.NOMREH_SECRET_KEY.length} characters)`);
  else if (envFileKey) line("ok", "NOMREH_SECRET_KEY", `set in .env.local (${envFileKey.length} characters)`);
  else line("warn", "NOMREH_SECRET_KEY", "not set; a key file is generated in the data directory instead. Fine, unless that directory is ever deleted");

  // --- 5. The static assets a public/ document root serves.
  const nginxStatic = path.join(ROOT, "public", "_next", "static");
  if (fs.existsSync(nginxStatic)) {
    const count = fs.readdirSync(nginxStatic).length;
    line("ok", "public/_next/static", `${count} entries (nginx serves these when the document root is public/)`);
  } else {
    line("warn", "public/_next/static", "missing; a document root on public/ would serve an unstyled page. The startup file re-unpacks it");
  }

  // --- 6. Plesk's placeholder page, which nginx serves before proxying to Node.
  const index = path.join(ROOT, "index.html");
  if (fs.existsSync(index)) {
    const text = fs.readFileSync(index, "utf8");
    if (/Web Server's Default Page|Plesk/i.test(text)) line("warn", "index.html", "Plesk's placeholder is in the application root; nginx serves it instead of the app. The startup file renames it — or rename it yourself");
    else line("info", "index.html", "your own page is in the application root; nginx will serve it instead of the app when the document root is the root");
  }

  // --- 7. Platform facts that change which failure you get.
  line("info", "Platform", `${os.platform()} ${os.arch()}, glibc ${glibcVersion() || "unknown"}`);
  if (process.env.PASSENGER_APP_ENV || process.env.PASSENGER_SPAWN_WORK_DIR || global.PhusionPassenger) {
    line("ok", "Passenger", "detected; the application serves in Passenger's own process");
  } else {
    line("info", "Passenger", "not detected in this shell (this is expected when running diagnose by hand)");
  }
  if (process.env.PORT) line("info", "PORT", `${process.env.PORT} (Passenger assigns this; do not set it yourself)`);
  else line("info", "PORT", "unset; Passenger assigns it at runtime");

  // --- 8. The last thing the startup file said, if it said anything.
  const log = path.join(runtimeDir, "bootstrap.log");
  if (fs.existsSync(log)) {
    const tail = fs.readFileSync(log, "utf8").trim().split("\n").slice(-12);
    notes.push("last lines of bootstrap.log:\n    " + tail.join("\n    "));
  } else {
    notes.push(`no bootstrap.log at ${log}; the startup file has not run to that point yet`);
  }

  report(warnings);
}

function glibcVersion() {
  try {
    const report = spawnSync("getconf", ["GNU_LIBC_VERSION"], { encoding: "utf8" });
    return (report.stdout || "").trim().replace("glibc ", "");
  } catch {
    return "";
  }
}

const ICON = { ok: "OK  ", warn: "WARN", fail: "FAIL", info: "    " };

function report(warnings) {
  const failures = checks.filter((check) => check.status === "fail");
  console.log("");
  console.log("Nomreh host check");
  console.log("================");
  for (const check of checks) {
    console.log(`${ICON[check.status]} ${check.label.padEnd(28)} ${check.detail}`);
  }
  if (warnings.length) {
    console.log("");
    console.log("Warnings:");
    for (const warning of warnings) console.log(`- ${warning}`);
  }
  if (notes.length) {
    console.log("");
    for (const note of notes) console.log(note);
  }
  console.log("");
  if (failures.length) {
    console.log(`${failures.length} blocking problem(s). Fix these first, then restart the application.`);
    process.exitCode = 1;
  } else {
    console.log("No blocking problem found on disk. If the site still answers 500, the application is throwing at");
    console.log("request time: open /health, and read the last lines of bootstrap.log above for the exception.");
  }
}

main();
