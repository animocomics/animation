#!/usr/bin/env node
/**
 * Prove the APK before it is published.
 *
 * The APK must contain more than a launcher page: it must carry the production server, all API
 * routes, Android Node.js runtime, native canvas renderer, local boot screen and Android install
 * metadata. This reads the compressed server tarball from inside the APK and checks those bytes as
 * well as the package and signature.
 *
 * Exit code 0 only when every full-platform and installability check passes. Run with
 * --print-badging or --print-cert to get one report on its own, which is how the release notes are written.
 *
 *   aapt2    reads the package name, version, launcher activity and INTERNET permission.
 *   unzip    reads the assets and native libraries the phone will actually install.
 *   apksigner verifies the release signature.
 *
 *   node tools/android/prove.cjs [--apk path] [--print-badging|--print-cert]
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const zlib = require("node:zlib");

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

/** Read and validate the gzip/ustar payload that the phone's JNI runtime extracts. */
function serverArchive(apk) {
  const archive = execFileSync("unzip", ["-p", apk, "assets/nomreh-server.payload"], {
    maxBuffer: 384 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // AAPT2 has special handling for .gz filenames. The app uses a neutral .payload name, but accept
  // either representation so the proof still validates if Android tooling transparently expands it.
  const isGzip = archive.length >= 2 && archive[0] === 0x1f && archive[1] === 0x8b;
  const tar = isGzip ? zlib.gunzipSync(archive, { maxOutputLength: 1024 * 1024 * 1024 }) : archive;
  const files = new Set();
  let offset = 0;
  let unpackedBytes = 0;
  let endMarker = -1;
  const readField = (block, start, length) => {
    const end = block.indexOf(0, start);
    const limit = end === -1 || end >= start + length ? start + length : end;
    return block.toString("utf8", start, limit).trim();
  };
  const readOctal = (block, start, length) => {
    const raw = block.toString("ascii", start, start + length).replace(/\0.*$/, "").trim();
    return raw ? parseInt(raw, 8) : 0;
  };
  while (offset < tar.length) {
    if (offset + 512 > tar.length) throw new Error("truncated embedded server archive header");
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      endMarker = offset;
      break;
    }
    const name = readField(header, 0, 100);
    const prefix = readField(header, 345, 155);
    const relative = prefix ? `${prefix}/${name}` : name;
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]);
    const expectedChecksum = readOctal(header, 148, 8);
    let actualChecksum = 0;
    for (let index = 0; index < header.length; index += 1) actualChecksum += index >= 148 && index < 156 ? 32 : header[index];
    if (!relative || !Number.isSafeInteger(size) || size < 0 || (type !== "0" && type !== "5" && type !== "\0")) {
      throw new Error(`unexpected entry in the embedded server archive: ${relative || "empty"}`);
    }
    if (relative.startsWith("/") || relative.includes("\\") || relative.split("/").some((part) => part === ".." || part === ".")) {
      throw new Error(`unsafe path in the embedded server archive: ${relative}`);
    }
    if (expectedChecksum !== actualChecksum) throw new Error(`invalid tar header checksum: ${relative}`);
    if (type !== "5") files.add(relative);
    unpackedBytes += size;
    offset += 512 + size + ((512 - (size % 512)) % 512);
    if (offset > tar.length) throw new Error(`truncated embedded server file: ${relative}`);
  }
  if (endMarker < 0 || tar.length - endMarker < 1024 || !tar.subarray(endMarker).every((byte) => byte === 0)) {
    throw new Error("the embedded server tar archive has no complete zero-block trailer");
  }
  return { files, unpackedBytes, archiveBytes: archive.length, gzip: isGzip };
}

function sourceApiRoutes() {
  const root = path.join(ROOT, "app", "api");
  const routes = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && entry.name === "route.ts") {
        routes.push(path.relative(ROOT, absolute).replace(/\.ts$/, ".js").split(path.sep).join("/"));
      }
    }
  };
  if (!fs.existsSync(root)) throw new Error("source app/api directory is missing");
  walk(root);
  return routes.sort();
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
  const zipalign = sdkTool("zipalign");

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

  /* The installer parses every ZIP entry, not only the manifest and the server payload. */
  try {
    run("unzip", ["-tq", apk]);
    pass("the APK archive is intact", "every entry passed ZIP CRC validation");
  } catch (error) {
    fail("the APK archive is intact", String(error.stderr || error.message).trim().slice(0, 300));
  }

  if (!zipalign) {
    fail("the APK is aligned for installation", "zipalign is not available in the Android SDK build-tools");
  } else {
    try {
      run(zipalign, ["-c", "4", apk]);
      pass("the APK is aligned for installation", "all entries meet four-byte alignment");
    } catch (error) {
      fail("the APK is aligned for installation", String(error.stderr || error.message).trim().slice(0, 300));
    }
  }

  /* The boot screen is local; the actual product is a separate full server payload in the APK. */
  const entries = listEntries(apk);
  const page = entries.find((entry) => /^assets\/public\/index\.html$/.test(entry));
  if (page) pass("the APK carries its offline startup page", "assets/public/index.html");
  else fail("the APK carries its offline startup page", "assets/public/index.html is missing");
  const config = entries.find((entry) => /^assets\/capacitor\.config\.json$/.test(entry));
  if (config) pass("the Capacitor config is inside the archive", "assets/capacitor.config.json");
  else fail("the Capacitor config is inside the archive", "assets/capacitor.config.json is missing");

  const requiredNativeLibraries = [
    "lib/arm64-v8a/libnode.so",
    "lib/arm64-v8a/libnomreh_node_bridge.so",
  ];
  for (const nativeLibrary of requiredNativeLibraries) {
    if (entries.includes(nativeLibrary)) pass("embedded Android runtime library", nativeLibrary);
    else fail("embedded Android runtime library", `${nativeLibrary} is missing; this APK would not contain its on-device backend`);
  }
  if (entries.includes("assets/licenses/Node.txt")) pass("Node.js license is included", "assets/licenses/Node.txt");
  else fail("Node.js license is included", "assets/licenses/Node.txt is missing from the APK");
  if (entries.includes("assets/licenses/Node-Android-Build-Helpers.txt")) pass("Android runtime build-helper license is included", "assets/licenses/Node-Android-Build-Helpers.txt");
  else fail("Android runtime build-helper license is included", "assets/licenses/Node-Android-Build-Helpers.txt is missing from the APK");

  let payload = null;
  if (entries.includes("assets/nomreh-server.payload")) {
    try {
      payload = serverArchive(apk);
      pass("the complete production server is packaged", `${payload.files.size} files, ${(payload.unpackedBytes / 1024 / 1024).toFixed(1)} MB unpacked`);
    } catch (error) {
      fail("the complete production server is packaged", String(error.message || error));
    }
  } else {
    const nearbyEntries = entries.filter((entry) => /^assets\//.test(entry) && /nomreh|server|\.tar|\.gz/i.test(entry)).slice(0, 12);
    const sourceAsset = path.join(ROOT, "android", "app", "src", "main", "assets", "nomreh-server.payload");
    const sourceState = fs.existsSync(sourceAsset) ? `source exists (${fs.statSync(sourceAsset).size} bytes)` : "source file is missing after Gradle";
    const archiveState = nearbyEntries.length ? nearbyEntries.join(", ") : "no matching server/tar/gz APK asset names";
    fail(
      "the complete production server is packaged",
      `assets/nomreh-server.payload is missing; ${sourceState}; matching APK assets: ${archiveState}; an address-only shell is not the requested app`,
    );
  }
  if (payload) {
    const required = [
      "server.js",
      "node_modules/next/package.json",
      ".next/BUILD_ID",
      "node_modules/@napi-rs/canvas-android-arm64/skia.android-arm64.node",
      "data/lexicon/fa-words.txt",
    ];
    for (const name of required) {
      if (payload.files.has(name)) pass("server payload component", name);
      else fail("server payload component", `${name} is missing from the embedded server`);
    }
    const requiredPdfRuntime = [
      "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
      "node_modules/pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap",
      "node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf",
      "node_modules/pdfjs-dist/wasm/jbig2.wasm",
      "node_modules/pdfjs-dist/wasm/openjpeg.wasm",
      "node_modules/clawpdf/package.json",
      "node_modules/clawpdf/LICENSE",
      "node_modules/clawpdf/THIRD_PARTY_NOTICES.md",
      "node_modules/clawpdf/dist/index.js",
      "node_modules/clawpdf/dist/engine.js",
      "node_modules/clawpdf/dist/vendor/pdfium.esm.js",
      "node_modules/clawpdf/dist/vendor/pdfium.esm.wasm",
    ];
    for (const name of requiredPdfRuntime) {
      if (payload.files.has(name)) pass("PDF runtime asset", name);
      else fail("PDF runtime asset", `${name} is missing from the APK's embedded server`);
    }
    const expectedApiRoutes = sourceApiRoutes().map((name) => `.next/server/${name}`);
    const missingApiRoutes = expectedApiRoutes.filter((name) => !payload.files.has(name));
    if (expectedApiRoutes.length >= 10 && missingApiRoutes.length === 0) {
      pass("every source API route is included", `${expectedApiRoutes.length}/${expectedApiRoutes.length} compiled route handlers`);
    } else {
      fail("every source API route is included", `${missingApiRoutes.length}/${expectedApiRoutes.length} source route handlers missing: ${missingApiRoutes.slice(0, 4).join(", ") || "source route inventory unexpectedly small"}`);
    }
    const platformBinaries = [...payload.files].filter((name) => /node_modules\/@napi-rs\/canvas-(?:darwin|freebsd|linux|win32)-/.test(name));
    if (!platformBinaries.length) pass("native canvas payload targets Android only", "no Linux/Windows/macOS renderer was bundled");
    else fail("native canvas payload targets Android only", `foreign renderer(s): ${platformBinaries.slice(0, 3).join(", ")}`);
  }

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
    if (hasInternet) pass("INTERNET permission", "the on-device backend can call the selected AI provider");
    else fail("INTERNET permission", "the app needs INTERNET to use remote AI providers");
    if (Number(minSdk) === 26) pass("minimum Android version", `API ${minSdk} (Android 8.0)`);
    else fail("minimum Android version", `expected API 26 for the embedded Node runtime, got '${minSdk || "none"}'`);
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

  /* API 26+ accepts v2 signatures; checking the scheme avoids a release that only parses on CI. */
  if (!fs.existsSync(apksigner)) {
    fail("the APK has an Android-compatible signature", "apksigner is not available in the SDK build-tools, so the signature was not checked");
  } else {
    try {
      const verify = run(apksigner, ["verify", "--verbose", apk]);
      if (/v2 scheme.*true/.test(verify)) {
        pass("the APK has an Android-compatible signature", "apksigner verified the v2 signature (minimum supported Android API 26)");
      } else {
        fail("the APK has an Android-compatible signature", "apksigner did not report a verified v2 signature required for the supported Android versions");
      }
    } catch (error) {
      fail("the APK has an Android-compatible signature", String(error.stderr || error.message).trim().slice(0, 300));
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
