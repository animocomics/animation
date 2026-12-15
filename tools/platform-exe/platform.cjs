/**
 * نمره — the whole platform in one executable.
 *
 * What runs: the Next.js server this repository builds, with every page, every API route, the
 * admin panel, the grading flow and the handwriting knowledge base. Not a panel beside the
 * product, not a demo of it.
 *
 * How it can be one file: Node's SEA puts a single script inside a copy of `node.exe`. The
 * platform is ~150 MB of server code and native binaries, so it travels as a tar archive
 * inside that script and is unpacked once into the operator's data directory. The first run
 * writes it out; every run after that starts the server directly.
 *
 * What it cannot do, and says instead of pretending:
 *   - grading needs a vision model and therefore an API key, which the operator enters in
 *     «تنظیمات» (the admin account is seeded on first run);
 *   - the knowledge base needs to fetch from the internet the first time it fills itself.
 * Both are the same requirements as the deployed platform. Neither is a limitation of the
 * .exe.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const zlib = require("zlib");
const { spawn } = require("child_process");

const VERSION = "1.0.2";
const PORT = Number(process.env.NOMREH_PORT || process.env.PORT || 4860);

/** Where the platform's own files live. Kept out of the data directory when asked. */
function homeDir() {
  const dir = process.env.NOMREH_HOME || path.join(os.homedir(), ".nomreh");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * One-time unpack.
 *
 * The marker holds the app version, so a newer executable replaces an older extraction
 * instead of running last release's code — the failure that makes "I built a new .exe and
 * nothing changed" so hard to diagnose.
 */
function unpackApp() {
  const root = path.join(homeDir(), "app-" + VERSION);
  const marker = path.join(root, ".complete");
  if (fs.existsSync(marker)) return root;
  const blob = zlib.gunzipSync(Buffer.from(globalThis.__NOMREH_APP, "base64"));
  fs.mkdirSync(root, { recursive: true });
  let offset = 0;
  let files = 0;
  while (offset + 512 <= blob.length) {
    const header = blob.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    const type = header.subarray(156, 157).toString("ascii");
    offset += 512;
    if (!name) break;
    const target = path.join(root, name);
    // A name from the archive must never be able to escape the extraction folder.
    if (!target.startsWith(root + path.sep) && target !== root) throw new Error("archive entry outside the target folder: " + name);
    if (type === "5") {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === "0") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, blob.subarray(offset, offset + size));
      files += 1;
    }
    offset += Math.ceil(size / 512) * 512;
  }
  fs.writeFileSync(marker, new Date().toISOString());
  return root;
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    else if (process.platform === "darwin") spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    else spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // No browser is not a failure: the address is printed below either way.
  }
}

function waitForServer(url, done) {
  let tries = 0;
  const tick = () => {
    tries += 1;
    const request = http.get(url, (response) => { response.resume(); done(true); });
    request.on("error", () => { if (tries > 120) return done(false); setTimeout(tick, 500); });
    request.setTimeout(2000, () => request.destroy());
  };
  tick();
}

function main() {
  console.log("\n  نمره — پلتفرم تصحیح اوراق");
  console.log(`  نسخه ${VERSION}\n`);
  const root = unpackApp();
  const dataDir = process.env.NOMREH_DATA_DIR || path.join(homeDir(), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const port = PORT;
  console.log(`  پرونده‌های برنامه: ${root}`);
  console.log(`  پوشهٔ داده: ${dataDir}`);
  console.log(`  آدرس: http://127.0.0.1:${port}\n`);

  const serverFile = path.join(root, "server.js");
  if (!fs.existsSync(serverFile)) {
    console.error("  server.js در بستهٔ برنامه نبود؛ این فایل .exe ناقص ساخته شده است.");
    process.exit(1);
  }

  // The server must run in this process. `process.execPath` inside a single executable is the
  // executable itself, so spawning it would start another copy of this launcher, which would
  // start another — an unattended fork bomb that only stops when memory runs out. (That is not
  // hypothetical; it is what the first build did.)
  process.chdir(root);
  process.env.NODE_ENV = "production";
  process.env.PORT = String(port);
  process.env.HOSTNAME = "127.0.0.1";
  process.env.NOMREH_DATA_DIR = dataDir;
  // The seeded accounts, stated here so the first run has a way in. An operator who wants
  // different ones sets these before starting the file.
  process.env.NOMREH_ADMIN_USERNAME = process.env.NOMREH_ADMIN_USERNAME || "admin";
  process.env.NOMREH_ADMIN_PASSWORD = process.env.NOMREH_ADMIN_PASSWORD || "123456789";
  process.env.NOMREH_TEACHER_USERNAME = process.env.NOMREH_TEACHER_USERNAME || "teacher";
  process.env.NOMREH_TEACHER_PASSWORD = process.env.NOMREH_TEACHER_PASSWORD || "123456789";
  process.env.NOMREH_KNOWLEDGE_USERNAME = process.env.NOMREH_KNOWLEDGE_USERNAME || process.env.NOMREH_REVIEWER_USERNAME || "knowledge";
  process.env.NOMREH_KNOWLEDGE_PASSWORD = process.env.NOMREH_KNOWLEDGE_PASSWORD || process.env.NOMREH_REVIEWER_PASSWORD || "123456789";
  // The first published EXE accidentally used `knowledge` as the teacher login. Rename that
  // teacher once, keeping its user id/workspace, then seed the knowledge-only account.
  process.env.NOMREH_MIGRATE_LEGACY_KNOWLEDGE_TEACHER = "1";
  // Upgrade users of the first published EXE from its old built-in admin default, but preserve
  // passwords they chose themselves. The migration runs once when the database is opened.
  process.env.NOMREH_ADMIN_MIGRATE_FROM_PASSWORD = process.env.NOMREH_ADMIN_MIGRATE_FROM_PASSWORD || "Admin@1405";

  waitForServer(`http://127.0.0.1:${port}/login`, (up) => {
    if (up) {
      console.log(`\n  آماده است: http://127.0.0.1:${port}`);
      const credentialHint = (password) => password === "123456789" ? "123456789" : "(رمز تنظیم‌شده)";
      console.log(`  ورود مدیر: ${process.env.NOMREH_ADMIN_USERNAME} / ${credentialHint(process.env.NOMREH_ADMIN_PASSWORD)}`);
      console.log(`  ورود معلم: ${process.env.NOMREH_TEACHER_USERNAME} / ${credentialHint(process.env.NOMREH_TEACHER_PASSWORD)}`);
      console.log(`  ورود پایگاه دانش: ${process.env.NOMREH_KNOWLEDGE_USERNAME} / ${credentialHint(process.env.NOMREH_KNOWLEDGE_PASSWORD)}\n`);
      if (process.env.NOMREH_NO_BROWSER !== "1") openBrowser(`http://127.0.0.1:${port}/login`);
    } else {
      console.log("\n  سرور بالا نیامد؛ خروجی بالا را ببینید.");
    }
  });

  try {
    // A single executable's own script cannot require user modules, but a require bound to a
    // real path can — that is the whole reason the extracted server starts at all.
    require("module").createRequire(serverFile)("./server.js");
  } catch (error) {
    console.error("  سرور اجرا نشد:", error && error.message ? error.message : error);
    process.exit(1);
  }
}

main();
