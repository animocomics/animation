#!/usr/bin/env node
/**
 * Assemble the offline startup page that hands the WebView to the full local application.
 *
 * The product itself is separately bundled into the APK as a production Next server plus an embedded
 * Node runtime (`package-runtime.cjs` and the Android JNI bridge). This small page is only shown while
 * Android extracts/starts that runtime; it does not ask for a school server or contain a second copy
 * of the product's screens.
 *
 * Capacitor wants a `webDir` full of static files. This copies `mobile/src` there and refuses to
 * produce an empty directory, because a missing startup page would leave the installer on a blank
 * WebView while the local server boots.
 *
 *   node tools/android/web.cjs        # or: npm run mobile:web
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const SOURCE = path.join(ROOT, "mobile", "src");
const TARGET = path.join(ROOT, "mobile", "www");
const BRAND_MARK = path.join(ROOT, "public", "nomreh-mark.svg");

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
  if (!fs.existsSync(BRAND_MARK)) {
    throw new Error(`public/nomreh-mark.svg is missing: the launcher and startup page must use the product mark`);
  }
  fs.rmSync(TARGET, { recursive: true, force: true });
  copy(SOURCE, TARGET);
  fs.copyFileSync(BRAND_MARK, path.join(TARGET, "nomreh-mark.svg"));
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
