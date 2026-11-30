"use strict";
/**
 * Make this checkout installable on Windows, without changing what Linux installs.
 *
 * Three entries in `package.json` name a platform: the canvas binary, the esbuild binary and the
 * TypeScript compiler binary, all declared `os: linux`. They are direct dependencies, so npm
 * refuses the entire tree on a Windows runner (EBADPLATFORM) — it does not skip them, and it is
 * right not to. The deployed server is Linux and keeps exactly what it has.
 *
 * This script rewrites `package.json` in the runner's own checkout only:
 *   - the Linux binaries are replaced by the Windows canvas build;
 *   - TypeScript becomes the ordinary published package, whose 7.x build is a native binary
 *     distribution and does not exist for Windows at that version (5.9 type-checks this
 *     repository cleanly — checked before it was written here).
 *
 * The lock file is regenerated in the runner afterwards, because a lock file that disagrees
 * with `package.json` makes `npm ci` fail, which would look like the same bug again.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const pkgPath = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

const REMOVE = ["@napi-rs/canvas-linux-x64-gnu", "@napi-rs/canvas-linux-x64-musl", "@esbuild/linux-x64", "@typescript/typescript-linux-x64"];
const changes = [];

for (const section of ["dependencies", "devDependencies"]) {
  for (const name of REMOVE) {
    if (pkg[section] && pkg[section][name]) {
      delete pkg[section][name];
      changes.push(`removed ${name} from ${section}`);
    }
  }
}

pkg.dependencies = pkg.dependencies || {};
if (!pkg.dependencies["@napi-rs/canvas-win32-x64-msvc"]) {
  // Same version as the canvas package itself: the binary and the loader must match.
  const canvasVersion = String(pkg.dependencies["@napi-rs/canvas"] || "").replace(/^[^\d]*/, "") || "0.1.100";
  pkg.dependencies["@napi-rs/canvas-win32-x64-msvc"] = canvasVersion;
  changes.push(`added @napi-rs/canvas-win32-x64-msvc@${canvasVersion}`);
}

pkg.devDependencies = pkg.devDependencies || {};
if (pkg.devDependencies.typescript && pkg.devDependencies.typescript !== "5.9.2") {
  changes.push(`typescript ${pkg.devDependencies.typescript} → 5.9.2 (a published compiler that runs on Windows)`);
  pkg.devDependencies.typescript = "5.9.2";
}

fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
fs.rmSync(path.join(ROOT, "package-lock.json"), { force: true });
console.log(changes.join("\n") || "nothing to change");
// Install without scripts: the canvas package's postinstall would fetch the wrong binary.
//
// `npm` on Windows is `npm.cmd`, and execFile does not resolve `.cmd` — it fails with ENOENT
// before npm ever runs, which reads like a dependency problem and is not one. Asking the shell
// to run it is the only portable way to call the npm that ships with Node.
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
execFileSync(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd: ROOT,
  stdio: "inherit",
  shell: process.platform === "win32",
});
