#!/usr/bin/env node
/**
 * Test the app's only own screen: the address the teacher types becomes the address the WebView opens.
 *
 * The page lives inside the APK, so the copy that matters is the one in the archive or on disk being
 * packaged — not a copy in `mobile/src` that a later edit could leave behind. This reads the HTML
 * that will actually ship, takes the one function out of it, and runs it against inputs a teacher
 * really types: a bare domain, a school server's IP with a port, Persian digits from a Persian
 * keyboard, and two things that are not addresses at all.
 *
 *   node tools/android/prove-page.cjs                      # mobile/src/index.html
 *   node tools/android/prove-page.cjs --from-apk <file>     # assets/public/index.html inside an APK
 *   node tools/android/prove-page.cjs --from <file>
 *
 * A wrong address here means a teacher cannot reach their school's server at all, which is the whole
 * app, so a failure exits non-zero.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const argv = process.argv.slice(2);
const flag = (name, fallback = "") => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

/** The cases, with what a teacher would reasonably expect each to become. */
const CASES = [
  { input: "nomreh.example.com", expect: "https://nomreh.example.com", why: "a bare public domain gets https" },
  { input: "https://nomreh.example.com/", expect: "https://nomreh.example.com", why: "a trailing slash is not part of the address" },
  { input: "192.168.1.20:3000", expect: "http://192.168.1.20:3000", why: "a school server on the local network has no certificate" },
  { input: "http://127.0.0.1:3000", expect: "http://127.0.0.1:3000", why: "a local address is used as given" },
  { input: "۱۰.۰.۰.۵:۳۰۰۰", expect: "http://10.0.0.5:3000", why: "Persian digits from a Persian keyboard" },
  { input: "  Nomreh.Example.com/app  ", expect: "https://nomreh.example.com/app", why: "a subdirectory install, with stray spaces" },
  { input: "", expect: "", why: "nothing typed is not an address" },
  { input: "not a url at all", expect: "", why: "a sentence is refused, not turned into a hostname" },
  { input: "myserver:3000", expect: "http://myserver:3000", why: "a bare machine name with a port is a real school server" },
  { input: "notaurl", expect: "", why: "one word with no dot and no port is a typo, not an address" },
];

function htmlFrom(options) {
  if (options.apk) {
    // Read it out of the archive, because that is the copy the phone will load.
    return execFileSync("unzip", ["-p", options.apk, "assets/public/index.html"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  }
  if (options.from) return fs.readFileSync(path.resolve(options.from), "utf8");
  return fs.readFileSync(path.join(ROOT, "mobile", "src", "index.html"), "utf8");
}

function main() {
  const html = htmlFrom({ apk: flag("from-apk"), from: flag("from") });
  if (!html.includes("nomrehNormalise")) {
    throw new Error("the page has no nomrehNormalise(); the address form was changed and this test no longer sees it");
  }
  /* Only the normaliser: the rest of the page needs a DOM, a form and localStorage. */
  const script = html.split("<script>")[1].split("</script>")[0];
  /* The assignment, not the first mention: the name also appears in the comment above it, and a
   * slice that starts inside a comment is a syntax error that says nothing about the page. */
  const start = script.indexOf("window.nomrehNormalise = function");
  const end = script.indexOf("(function () {", start);
  if (start === -1 || end === -1) throw new Error("could not isolate the normaliser in the shipped page");
  const sandbox = { window: {} };
  new Function("window", "URL", script.slice(start, end))(sandbox.window, URL);
  if (typeof sandbox.window.nomrehNormalise !== "function") throw new Error("nomrehNormalise did not define a function");

  let failed = 0;
  for (const testCase of CASES) {
    const result = sandbox.window.nomrehNormalise(testCase.input);
    const got = result && result.url ? result.url : "";
    const ok = got === testCase.expect;
    if (!ok) failed += 1;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${JSON.stringify(testCase.input)} → ${JSON.stringify(got || "(refused)")}${ok ? "" : `  expected ${JSON.stringify(testCase.expect)} — ${testCase.why}`}`);
  }
  if (failed) {
    console.error(`\n${failed} of ${CASES.length} address cases failed. A teacher would not be able to reach their server.`);
    process.exit(1);
  }
  console.log(`\nall ${CASES.length} address cases pass`);
}

try {
  main();
} catch (error) {
  console.error(error.message || error);
  process.exit(1);
}
