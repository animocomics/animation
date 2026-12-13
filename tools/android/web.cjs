#!/usr/bin/env node
/**
 * Assemble what the Android app carries inside itself.
 *
 * The APK ships exactly one page — the "which server?" screen — and nothing else. Nomreh itself is a
 * server a school runs, so bundling the product into the app would mean shipping a second copy of the
 * code that would immediately be out of date, and it could not work anyway: the product needs Node,
 * SQLite and native canvas, none of which an APK can run as a web page.
 *
 * Capacitor wants a `webDir` full of static files. This copies `mobile/src` there and refuses to
 * produce an empty directory, because an APK whose WebView loads nothing opens to a white screen and
 * looks broken rather than misconfigured.
 *
 *   node tools/android/web.cjs        # or: npm run mobile:web
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const SOURCE = path.join(ROOT, "mobile", "src");
const TARGET = path.join(ROOT, "mobile", "www");

function copy(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    if (fs.statSync(source).isDirectory()) copy(source, target);
    else fs.copyFileSync(source, target);
  }
}

function main() {
  if (!fs.existsSync(path.join(SOURCE, "index.html"))) {
    throw new Error(`mobile/src/index.html is missing: the app would open to a blank page`);
  }
  fs.rmSync(TARGET, { recursive: true, force: true });
  copy(SOURCE, TARGET);
  const files = [];
  const walk = (directory) => {
    for (const name of fs.readdirSync(directory)) {
      const absolute = path.join(directory, name);
      if (fs.statSync(absolute).isDirectory()) walk(absolute);
      else files.push(path.relative(TARGET, absolute));
    }
  };
  walk(TARGET);
  if (!files.includes("index.html")) throw new Error("the copied web directory has no index.html");
  console.log(`mobile/www: ${files.length} file(s): ${files.join(", ")}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
