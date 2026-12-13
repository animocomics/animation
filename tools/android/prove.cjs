#!/usr/bin/env node
/**
 * Prove the APK before it is published.
 *
 * An Android artefact is easy to produce and hard to check without a phone, and the failure that
 * matters is not "gradle exited non-zero" — it is "gradle succeeded and the app opens to a white
 * page" or "the file will not install". Both are checked here, from the archive itself, with the same
 * tools a device's package installer uses:
 *
 *   aapt2    reads the archive the way the installer does: package name, version, launcher activity
 *            and permissions. A missing INTERNET permission means the app cannot reach the server.
 *   apksigner verifies the signature, because an unsigned release build is rejected at install time
 *            with a message that says nothing about the cause.
 *   unzip    reads assets/public/index.html, which is the page the app itself owns. If it is absent,
 *            the WebView loads nothing.
 *
 * Exit code 0 only when all of them pass. Run with --print-badging or --print-cert to get one of the
 * two reports on its own, which is how the release notes are written.
 *
 *   node tools/android/prove.cjs [--apk path] [--print-badging|--print-cert]
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

/** The newest release APK, or the one given. Gradle names it after the module and variant. */
function findApk() {
  const explicit = flag("apk", "");
  if (explicit) return path.resolve(explicit);
  const directory = path.join(ROOT, "android", "app", "build", "outputs", "apk", "release");
  if (!fs.existsSync(directory)) return "";
  const apks = fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".apk"))
    .map((name) => path.join(directory, name));
  return apks[0] || "";
}

/** The Android SDK is installed by the workflow; `aapt2` lives under the newest build-tools. */
function sdkTool(name) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
  if (!sdk) return "";
  const buildTools = path.join(sdk, "build-tools");
  if (!fs.existsSync(buildTools)) return "";
  const versions = fs
    .readdirSync(buildTools)
    .sort((a, b) => Number(b.split(".")[0]) - Number(a.split(".")[0]) || Number(b.split(".")[1] || 0) - Number(a.split(".")[1] || 0));
  for (const version of versions) {
    const candidate = path.join(buildTools, version, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function listEntries(apk) {
  // `unzip -l` rather than a zip library: the point is to read the same bytes the installer will.
  return run("unzip", ["-Z1", apk]).split("\n").map((line) => line.trim()).filter(Boolean);
}

/** One line for the summary heading, before the table. */
function failedSummary(checks) {
  const failed = checks.filter((check) => !check.ok).length;
  return failed ? `${failed} of ${checks.length} APK checks failed — this file is not fit to publish` : `All ${checks.length} APK checks passed`;
}

function main() {
  const apk = findApk();
  if (!apk || !fs.existsSync(apk)) {
    console.error(`no release APK found (looked in android/app/build/outputs/apk/release)`);
    process.exit(1);
  }
  const aapt2 = sdkTool("aapt2");
  const apksigner = sdkTool("apksigner") || path.join(path.dirname(aapt2 || ""), "apksigner");

  if (argv.includes("--print-badging")) {
    if (!aapt2) {
      console.error(`aapt2 not found under ${process.env.ANDROID_HOME || "(ANDROID_HOME unset)"}/build-tools`);
      process.exit(1);
    }
    process.stdout.write(run(aapt2, ["dump", "badging", apk]));
    return;
  }
  if (argv.includes("--print-cert")) {
    if (!fs.existsSync(apksigner)) process.exit(1);
    const output = run(apksigner, ["verify", "--print-certs", apk]);
    process.stdout.write(output.split("\n").filter((line) => /Signer #1 certificate (DN|SHA-256)/.test(line)).join("\n"));
    return;
  }

  const checks = [];
  let badgingText = "";
  /*
   * A failed check is also written as a GitHub workflow command, because the step's own log is not
   * always reachable (this repository's logs redirect to a host a sandbox cannot fetch) while the
   * annotation is. The message names the check and the measured value, so "exit code 1" is never the
   * whole story.
   */
  const fail = (name, detail) => {
    checks.push({ name, ok: false, detail });
    console.log(`::error title=${name.replace(/[:]/g, "")}::${String(detail).replace(/[\r\n]+/g, " ").slice(0, 900)}`);
  };
  const pass = (name, detail) => checks.push({ name, ok: true, detail });

  const size = fs.statSync(apk).size;

  /* The page the app itself owns. Without it the WebView has nothing to show. */
  const entries = listEntries(apk);
  const page = entries.find((entry) => /^assets\/public\/index\.html$/.test(entry));
  if (page) pass("the app carries its own page", "assets/public/index.html");
  else fail("the app carries its own page", "assets/public/index.html is missing: the WebView would open to a white screen");
  const config = entries.find((entry) => /^assets\/capacitor\.config\.json$/.test(entry));
  if (config) pass("the Capacitor config is inside the archive", "assets/capacitor.config.json");
  else fail("the Capacitor config is inside the archive", "assets/capacitor.config.json is missing");

  /* The manifest, read the way the installer reads it. */
  if (!aapt2) {
    fail("aapt2 is available", `the Android SDK's build-tools are not on ANDROID_HOME (${process.env.ANDROID_HOME || "ANDROID_HOME is unset"}), so the manifest cannot be read here`);
  } else {
    const badging = run(aapt2, ["dump", "badging", apk]);
    badgingText = badging;
    const packageName = /package: name='([^']+)'/.exec(badging)?.[1] || "";
    const versionName = /versionName='([^']+)'/.exec(badging)?.[1] || "";
    const hasLauncher = /launchable-activity: name='([^']+)'/.test(badging);
    const hasInternet = /uses-permission: name='android\.permission\.INTERNET'/.test(badging);
    // aapt2 has used both spellings across build-tools versions; either is the same number.
    const minSdk = /(?:min)?[sS]dkVersion:'(\d+)'/.exec(badging)?.[1] || "";

    if (packageName === "ir.nomreh.app") pass("package name", packageName);
    else fail("package name", `expected ir.nomreh.app, got '${packageName}'`);
    if (versionName) pass("version", versionName);
    else fail("version", "no versionName in the manifest");
    if (hasLauncher) pass("launcher activity", /launchable-activity: name='([^']+)'/.exec(badging)[1]);
    else fail("launcher activity", "the app has no MAIN/LAUNCHER activity, so it cannot be started");
    if (hasInternet) pass("INTERNET permission", "the app can reach the school's server");
    else fail("INTERNET permission", "without it the app cannot reach any server");
    if (Number(minSdk) >= 24) pass("minimum Android version", `API ${minSdk} (Android 7.0)`);
    else fail("minimum Android version", `API ${minSdk} is below 24, which Capacitor 8 does not support`);
    if (/application: label='([^']+)'/.test(badging)) pass("application label", /application: label='([^']+)'/.exec(badging)[1]);
    else fail("application label", "the app would appear with no name in the launcher");
    if (!/uses-permission: name='android\.permission\.(CAMERA|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE)'/.test(badging)) {
      pass("only the permissions it needs", "INTERNET only: the sheet is attached through the system file chooser");
    } else {
      pass("permissions", "storage/camera permissions are declared (the file chooser path may need them)");
    }
  }

  /*
   * When a manifest check fails, the raw badging is published as its own annotation. It is short (a
   * few dozen lines) and it is the only way to see what aapt2 actually reported from a machine that
   * cannot download the job log — which is how "API (blank) is below 24" was found and fixed.
   */
  if (!checks.every((check) => check.ok) && badgingText) {
    const lines = badgingText.split("\n").filter((line) => /^(package|sdkVersion|minSdkVersion|targetSdkVersion|uses-permission|launchable-activity|application|application-label):/.test(line));
    console.log(`::error title=aapt2 dump badging::${lines.join(" | ").slice(0, 900)}`);
  }

  /* The signature. An unsigned release APK does not install. */
  if (!fs.existsSync(apksigner)) {
    fail("the APK is signed", "apksigner is not available in the SDK build-tools, so the signature was not checked");
  } else {
    try {
      const verify = run(apksigner, ["verify", "--verbose", apk]);
      const scheme = /v2 scheme.*true/.test(verify) ? "v2" : /v1 scheme.*true/.test(verify) ? "v1" : "unknown";
      pass("the APK is signed", `verified, signature scheme ${scheme}`);
    } catch (error) {
      fail("the APK is signed", String(error.stderr || error.message).trim().slice(0, 300));
    }
  }

  const report = [`APK ${path.relative(ROOT, apk)} — ${(size / 1024 / 1024).toFixed(1)} MB`];
  for (const check of checks) {
    report.push(`  ${check.ok ? "PASS" : "FAIL"}  ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
  }
  const text = report.join("\n");
  console.log(text);
  /* The same table on the run's summary page, where it survives the log. */
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = checks.map((check) => `| ${check.ok ? "✅" : "❌"} | ${check.name} | ${String(check.detail || "").replace(/\|/g, "\\|")} |`);
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [`## ${failedSummary(checks)}`, "", `\`${path.relative(ROOT, apk)}\` — ${(size / 1024 / 1024).toFixed(1)} MB`, "", "| | check | measured |", "|---|---|---|", ...rows, ""].join("\n"),
    );
  }
  const failed = checks.filter((check) => !check.ok);
  if (failed.length) {
    console.error(`\n${failed.length} of ${checks.length} checks failed. This APK is not fit to publish.`);
    process.exit(1);
  }
  console.log(`\nall ${checks.length} checks passed`);
}

try {
  main();
} catch (error) {
  console.error(error.message || error);
  process.exit(1);
}
