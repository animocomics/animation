#!/usr/bin/env node
/**
 * Builds the Windows .exe from the files in this folder.
 *
 * What this can and cannot promise, said here rather than discovered later:
 *
 *   `--sea`  uses Node's own single-executable support. The `node` binary is copied and the
 *            panel is appended to it, so the result runs with nothing installed.
 *            This needs Node 20+ on the machine that BUILDS it, and the target platform's
 *            own binary: a Linux node cannot be turned into a Windows .exe. Give it the
 *            Windows `node.exe` on Windows and you get `handwriting-lab.exe`.
 *   `--sea-host`
 *            builds the executable for the machine you are on. It runs here, on Linux, which
 *            is the only way to prove the packaging works before a Windows binary exists:
 *            if this produces a binary that serves the panel, the same steps on Windows
 *            produce the .exe. It does not prove anything about Windows itself.
 *   `--dir`  writes the plain folder with `start-windows.bat`. This always works, needs
 *            Node installed on the operator's PC once, and is what to ship when the build
 *            machine is not Windows.
 *
 * Usage:
 *   node build-exe.cjs --dir                 # portable folder (works from any OS)
 *   node build-exe.cjs --sea node.exe         # single .exe (build on Windows, Node 20+)
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const HERE = __dirname;
const OUT = path.join(HERE, "dist");
const NAME = "handwriting-lab";

function copy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function findLexicons() {
  const roots = [
    path.join(HERE, "data", "lexicon"),
    path.join(HERE, "..", "..", "data", "lexicon"),
  ];
  const root = roots.find((directory) => fs.existsSync(path.join(directory, "fa-words.txt")));
  if (!root) return { root: null, files: [] };
  const names = ["fa-words.txt", "dastkhat-words.txt"];
  return { root, files: names.map((name) => path.join(root, name)).filter((file) => fs.existsSync(file)) };
}

function buildDir() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  copy(path.join(HERE, "server.cjs"), path.join(OUT, "server.cjs"));
  copy(path.join(HERE, "panel.html"), path.join(OUT, "panel.html"));
  copy(path.join(HERE, "start-windows.bat"), path.join(OUT, "start-windows.bat"));
  copy(path.join(HERE, "README-fa.md"), path.join(OUT, "README-fa.md"));

  const lexicons = findLexicons();
  if (lexicons.root) {
    for (const file of lexicons.files) copy(file, path.join(OUT, "data", "lexicon", path.basename(file)));
    for (const name of ["README-fa.md", "LICENSE-lilak.txt", "LICENSE-dastkhat.txt"]) {
      const file = path.join(lexicons.root, name);
      if (fs.existsSync(file)) copy(file, path.join(OUT, "data", "lexicon", name));
    }
    console.log(`  lexicon: ${lexicons.files.map((file) => path.basename(file)).join(" + ")} → dist/data/lexicon/`);
  } else {
    console.log("  lexicon: not found — the lookup panel will report «unknown» for every word");
  }

  const files = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      // `vendor` holds the injector used to build the single file; it is not part of the
      // thing the operator runs.
      if (name === "vendor") continue;
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  })(OUT);
  const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  console.log(`  portable folder: ${files.length} files, ${(bytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`  → ${OUT}`);
}

// postject's CLI needs `commander`; unpacking only the first archive left it with a
// MODULE_NOT_FOUND that looked like a packaging failure on the runner.
const VENDOR = [
  { name: "postject", version: "1.0.0-alpha.6", sha256: "d1447b53e87d49ddaf7fb3350c870afafa72760eca47f6d5cce4cefd537e7d92", entry: "dist/cli.js" },
  { name: "commander", version: "9.5.0", sha256: "b64948bf68db38c26002a1a4b63b8ecb9a80e497e308fdaccbb179cf05142f52", entry: "index.js" },
];

function findPostject() {
  const candidates = [
    path.join(HERE, "..", "..", "node_modules", "postject", "dist", "cli.js"),
    path.join(HERE, "node_modules", "postject", "dist", "cli.js"),
    path.join(process.cwd(), "node_modules", "postject", "dist", "cli.js"),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

async function ensurePostject() {
  const installed = findPostject();
  if (installed) return installed;

  // Two packages, unpacked side by side: postject requires commander by name, so node's own
  // resolution finds it in the sibling folder without any node_modules layout.
  const vendorDir = path.join(OUT, "vendor");
  const entry = path.join(vendorDir, "postject", VENDOR[0].entry);
  if (fs.existsSync(entry)) return entry;

  for (const pkg of VENDOR) {
    const target = path.join(vendorDir, pkg.name);
    if (fs.existsSync(path.join(target, pkg.entry))) continue;
    const tarball = `https://registry.npmjs.org/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`;
    console.log(`  ${pkg.name}: fetching ${pkg.version}`);
    try {
      const response = await fetch(tarball, { signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
      if (digest !== pkg.sha256) throw new Error(`checksum mismatch: ${digest}`);
      // A .tgz is a tar archive with a gzip wrapper; Node can strip the wrapper natively.
      extractTar(require("node:zlib").gunzipSync(bytes), target, 1);
      if (!fs.existsSync(path.join(target, pkg.entry))) throw new Error(`archive did not contain ${pkg.entry}`);
      console.log(`    ${pkg.name} unpacked: ${fs.readdirSync(target).join(", ")}`);
    } catch (error) {
      console.error(`\n  could not obtain ${pkg.name}: ${String(error.message || error)}`);
      console.error(`  download ${tarball} and unpack it into ${target}\n`);
      return null;
    }
  }

  // postject looks for its dependency from its own folder, so plain node resolution needs a
  // `node_modules` beside it. A copy rather than a symlink: junctions are Windows-only and
  // symlinks need privileges on Windows, and neither should decide whether the build works.
  const sibling = path.join(vendorDir, "node_modules", "commander");
  if (!fs.existsSync(sibling)) {
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.cpSync(path.join(vendorDir, "commander"), sibling, { recursive: true });
  }
  return path.join(vendorDir, "postject", VENDOR[0].entry);
}

/**
 * Minimal tar reader: ustar headers, regular files only — enough for an npm tarball.
 *
 * `strip` drops leading path components. An npm tarball wraps everything in `package/`, and
 * keeping that wrapper puts `package.json` one level too deep for node's resolver: the
 * vendored `commander` was present but unresolvable, which on Windows looked exactly like
 * a missing dependency. On Linux it "worked" only because the repository's own
 * node_modules happened to be further up the tree.
 */
function extractTar(buffer, destination, strip = 0) {
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const name = rawName.split("/").slice(strip).join("/");
    const sizeField = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeField, 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const target = path.join(destination, name);
    if (!name) { offset += 512 + Math.ceil(size / 512) * 512; continue; }
    if (type === "0" || type === "\0") {
      if (!target.startsWith(path.resolve(destination))) throw new Error(`unsafe path in archive: ${name}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buffer.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
}

async function buildSea(runtimeBinary) {
  const hostBuild = runtimeBinary === "--host";
  const binary = hostBuild ? process.execPath : runtimeBinary;
  if (!binary || !fs.existsSync(binary)) {
    console.error("  --sea needs the path to the target platform's node binary (node.exe on Windows).");
    process.exit(1);
  }
  if (Number(process.versions.node.split(".")[0]) < 20) {
    console.error(`  --sea needs Node 20+ to build; this is ${process.versions.node}.`);
    process.exit(1);
  }
  buildDir();

  // Node's SEA wants a single JS entry point. The panel is embedded into the script so the
  // result is one file with no loose parts.
  const entry = path.join(OUT, "sea-entry.cjs");
  const panel = fs.readFileSync(path.join(OUT, "panel.html"), "utf8");
  // A `#!` line is only valid at the very top of a script. Concatenating it into the middle
  // of the entry makes the executable die with "Invalid or unexpected token".
  const server = fs.readFileSync(path.join(OUT, "server.cjs"), "utf8").replace(/^#![^\n]*\n/, "");
  // The word list travels inside the executable too: one file that cannot read Persian is
  // not a deliverable, and a loose `data/` folder beside an .exe is exactly what gets lost.
  const lexicons = findLexicons();
  const lexicon = lexicons.files.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  fs.writeFileSync(entry, [
    "// Generated: the panel and the vocabulary are embedded so the executable is one file.",
    `const EMBEDDED_PANEL = ${JSON.stringify(panel)};`,
    `globalThis.__HWLAB_LEXICON = ${JSON.stringify(lexicon)};`,
    server
      .replace('const PANEL = path.join(HERE, "panel.html");', "const PANEL = path.join(HERE, \"panel.html\");")
      .replace("res.end(fs.readFileSync(PANEL));", "res.end(EMBEDDED_PANEL);"),
  ].join("\n"), "utf8");

  const seaConfig = path.join(OUT, "sea-config.json");
  fs.writeFileSync(seaConfig, JSON.stringify({ main: entry, output: path.join(OUT, "sea-prep.blob"), disableExperimentalSEAWarning: true }, null, 2));
  execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

  const target = path.join(OUT, hostBuild ? NAME : `${NAME}.exe`);
  fs.copyFileSync(binary, target);

  // postject injects the blob into the copied binary.
  //
  // It is fetched straight from the npm registry, verified against a pinned sha256, and
  // unpacked into the build folder. No `npm install`: this repository sets
  // `ignore-scripts=true` and a CI runner checks out the code with no dependencies at all,
  // and a build that only works on a machine where somebody ran npm first is not a build.
  const postject = await ensurePostject();
  if (!postject) {
    fs.rmSync(target, { force: true });
    process.exit(1);
  }
  // Module resolution from the vendored CLI answered MODULE_NOT_FOUND on Windows while the
  // same layout worked on Linux. The resolution path is therefore stated explicitly instead
  // of relying on the walk up the directory tree.
  const vendorModules = path.join(OUT, "vendor", "node_modules");
  execFileSync(process.execPath, [postject, target, "NODE_SEA_BLOB", path.join(OUT, "sea-prep.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], {
    stdio: "inherit",
    env: { ...process.env, NODE_PATH: [vendorModules, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
  });
  fs.rmSync(entry, { force: true });
  fs.rmSync(seaConfig, { force: true });
  fs.rmSync(path.join(OUT, "sea-prep.blob"), { force: true });
  console.log(`  executable: ${target} (${(fs.statSync(target).size / 1024 / 1024).toFixed(1)} MB)`);
  console.log("  note: it still needs the data folder for samples; the panel asks for it on first run.");
}

const args = process.argv.slice(2);
if (args.includes("--sea-host")) {
  buildSea("--host").catch((error) => { console.error(error); process.exit(1); });
} else if (args.includes("--sea")) {
  buildSea(args[args.indexOf("--sea") + 1]).catch((error) => { console.error(error); process.exit(1); });
} else {
  buildDir();
  console.log("\n  To get a single .exe, run this on a Windows machine with Node 20+:");
  console.log("    node build-exe.cjs --sea C:\\path\\to\\node.exe\n");
}
