import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

/**
 * "Deploy and it works", with nobody able to type a command.
 *
 * Plesk's Git deployment copies files and runs nothing, and it copies only what Git tracks — so
 * `node_modules` and `.next` never arrive. The answer is a payload: a prebuilt application and a
 * Node 22 runtime that ship inside the repository, unpacked on the first request by
 * `scripts/plesk-bootstrap.cjs`. These tests check the pieces still line up; the end-to-end run
 * (clean tree, no `.next`, no `node_modules` → `/login` 200, three accounts 200) was done by hand
 * on a fresh directory and is what the operator depends on.
 */
const root = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("the payload exists and is a real gzip archive, not a placeholder", () => {
  const payload = path.join(root, "vendor", "nomreh-app.tar.gz");
  assert.ok(fs.existsSync(payload), "vendor/nomreh-app.tar.gz is the application the host unpacks");
  const size = fs.statSync(payload).size;
  // Measured: 80 MB with every optional binary present, 52 MB when the machine that built it had
  // installed with --omit=optional. Anything near zero means the packer wrote an empty archive,
  // which would look like a successful build.
  assert.ok(size > 40 * 1024 * 1024, `payload is only ${size} bytes`);
  const header = Buffer.alloc(2);
  const handle = fs.openSync(payload, "r");
  fs.readSync(handle, header, 0, 2, 0);
  fs.closeSync(handle);
  assert.equal(header.toString("hex"), "1f8b", "must be gzip: the bootstrap runs tar -xzf");
});

test("the payload carries the static assets a public/ document root serves", () => {
  // This is the regression that broke the operator's site: the first bundle shipped public/ with
  // only its two source files, so a document root on public/ had no CSS, no JS and no fonts.
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const listing = execFileSync("tar", ["-tzf", path.join(root, "vendor", "nomreh-app.tar.gz")], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const staticEntries = listing.split("\n").filter((line) => line.includes("./public/_next/static/"));
  assert.ok(staticEntries.length > 20, `only ${staticEntries.length} static entries under public/_next/static`);
});

test("the Node 22 runtime the bootstrap unpacks is the vendored, checksummed one", () => {
  const runtime = path.join(root, "scripts", "plesk-runtime", "node-v22.22.3-linux-x64-glibc-217.tar.xz");
  assert.ok(fs.existsSync(runtime));
  assert.equal(fs.statSync(runtime).size, 31403312);
  // Shipping one runtime, not two: a second gzip copy added 26 MB to every upload for nothing.
  assert.equal(fs.existsSync(path.join(root, "vendor", "node-runtime.tar.gz")), false);
});

test("the bootstrap runs on Node 17, because Plesk parses it with the host node", () => {
  const source = read("scripts/plesk-bootstrap.cjs");
  assert.doesNotMatch(source, /node:sqlite|structuredClone/);
  assert.doesNotMatch(source, /\?\?=|\|\|=|&&=/);
  // It must be able to explain itself: on a host with no shell, this log is the only diagnostic.
  assert.match(source, /vendor\/nomreh-app\.tar\.gz is missing/);
  assert.match(source, /glibc/);
});

test("the bootstrap installs nothing and compiles nothing", () => {
  const source = read("scripts/plesk-bootstrap.cjs");
  assert.doesNotMatch(source, /npm (ci|install)|execFileSync\("npm"/);
  assert.doesNotMatch(source, /next build/);
  // Unpacking twice must be avoided by a digest stamp, or every restart would rewrite 80 MB.
  assert.match(source, /digestOf\(PAYLOAD\)/);
  assert.match(source, /STAMP/);
});

test("the packer refuses to ship a build older than its source", () => {
  const source = read("scripts/build-release-bundle.cjs");
  // Learned the hard way: the first payload predated the accounts it was supposed to create, and
  // every login answered 401 with no visible reason.
  assert.match(source, /verifyFreshness\(\)/);
  assert.match(source, /older than .* source file/);
  assert.match(source, /verifyFreshness\(\);\n  verifyBuild\(\);/);
});

test("the starting accounts are seeded, and the login hint matches the seeded password", () => {
  const db = read("lib/server/db.ts");
  assert.match(db, /NOMREH_REVIEWER_USERNAME \|\| "knowledge"/);
  assert.match(db, /role: "reviewer"/);
  assert.match(db, /123456789/);
  const form = read("components/login-form.tsx");
  // One hint only — the sample teacher. `admin` and `knowledge` are seeded but never advertised on
  // the public login page, so the form must not mention them at all.
  assert.match(form, /setUsername\("teacher"\)/);
  assert.match(form, /setPassword\("123456789"\)/);
  assert.doesNotMatch(form, /fillAccount/);
  assert.doesNotMatch(form, /\badmin\b.{0,40}setUsername|setUsername\("admin"\)/);
  assert.doesNotMatch(form, /Admin@1405|Teacher@1405/);
});

test("a teacher's sidebar offers the guide, not the operator areas", () => {
  const shell = read("components/app-shell.tsx");
  // Still routed and still reachable — just not on the teacher's list.
  assert.doesNotMatch(shell, /href: "\/knowledge"/);
  assert.doesNotMatch(shell, /تنظیمات تصحیح<\/span>/);
  assert.match(shell, /href: "\/help", label: "راهنما"/);
  assert.doesNotMatch(shell, /nav-caption nav-caption-second">مدیریت</);
});

test("the grading stand-in can only be a local plain-HTTP address", () => {
  const route = read("app/api/grade/route.ts");
  // The override exists so the pipeline can be tested without a key. If it ever accepted a remote
  // host, a stray environment variable would turn the production grading path into a detour.
  assert.match(route, /url\.hostname === "127\.0\.0\.1"/);
  assert.match(route, /url\.protocol !== "http:"/);
  assert.match(route, /config = GRADING_STANDIN/);
  assert.match(route, /const firstCall = GRADING_STANDIN/);
  // And it must be reported at start-up: an ignored value looks exactly like an unconfigured provider.
  assert.match(route, /grade stand-in ignored/);
});
