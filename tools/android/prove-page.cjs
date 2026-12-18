#!/usr/bin/env node
/**
 * Prove the only HTML owned by the Capacitor layer is a safe startup screen, not a server-address
 * form or a fake copy of the product. The full app and APIs are in assets/nomreh-server.payload and
 * are proved separately by `prove-server.cjs` and `prove.cjs`.
 *
 *   node tools/android/prove-page.cjs                    # mobile/src/index.html
 *   node tools/android/prove-page.cjs --from <file>
 *   node tools/android/prove-page.cjs --from-apk <file>
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index < 0 ? "" : argv[index + 1] || "";
};

function pageFromOptions() {
  const apk = flag("from-apk");
  if (apk) return execFileSync("unzip", ["-p", path.resolve(apk), "assets/public/index.html"], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  const file = flag("from");
  return fs.readFileSync(file ? path.resolve(file) : path.join(ROOT, "mobile", "src", "index.html"), "utf8");
}

function main() {
  const html = pageFromOptions();
  if (/<input[^>]+(?:server|url)/i.test(html) || /nomrehNormalise/.test(html)) {
    throw new Error("the Capacitor page contains a server-address setup form; this APK must start the bundled app locally");
  }
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
  if (!scripts.length) throw new Error("the startup page has no runtime-ready signal");
  const bootScript = scripts.find((script) => script.includes("nomrehBootPageLoaded"));
  if (!bootScript) throw new Error("the startup page does not expose nomrehBootPageLoaded for MainActivity");
  const retryAction = /<button\b[^>]*id="retry"[^>]*onclick="([^"]+)"/i.exec(html)?.[1] || "";
  if (retryAction !== "window.NomrehAndroid.retryPlatform()") {
    throw new Error("the retry button must ask the native launcher to restart the embedded platform");
  }

  const elements = new Map(["status", "spinner", "retry"].map((id) => [id, {
    textContent: "",
    classes: new Set(),
    classList: {
      add(name) { this.owner.classes.add(name); },
      remove(name) { this.owner.classes.delete(name); },
    },
  }]));
  for (const element of elements.values()) element.classList.owner = element;
  const document = { getElementById: (id) => elements.get(id) };
  let retryCalls = 0;
  const window = { NomrehAndroid: { retryPlatform() { retryCalls += 1; } } };
  new Function("window", "document", bootScript)(window, document);

  const cases = [];
  cases.push({ name: "startup page signals readiness to the native launcher", ok: window.nomrehBootPageLoaded === true });
  window.nomrehSetStatus("در حال راه‌اندازی برنامه");
  cases.push({
    name: "progress status is shown while the embedded server starts",
    ok: elements.get("status").textContent === "در حال راه‌اندازی برنامه" && !elements.get("status").classes.has("error") && !elements.get("spinner").classes.has("hidden"),
  });
  window.nomrehStartupFailed("خطای آزمون");
  cases.push({
    name: "a startup error becomes visible with a retry button",
    ok: elements.get("status").textContent === "خطای آزمون" && elements.get("status").classes.has("error") && elements.get("spinner").classes.has("hidden") && elements.get("retry").classes.has("visible"),
  });
  new Function("window", retryAction)(window);
  cases.push({ name: "retry calls the native launcher instead of reloading only the WebView", ok: retryCalls === 1 });
  for (const test of cases) console.log(`  ${test.ok ? "PASS" : "FAIL"}  ${test.name}`);
  const failed = cases.filter((test) => !test.ok);
  if (failed.length) {
    console.error(`\n${failed.length}/${cases.length} startup-page checks failed`);
    process.exit(1);
  }
  console.log(`\nall ${cases.length} startup-page checks pass; no server URL is requested`);
}

try {
  main();
} catch (error) {
  console.error(error.message || error);
  process.exit(1);
}
