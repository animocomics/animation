#!/usr/bin/env node
/**
 * Builds the Windows .exe from the files in this folder.
 *
 * What this can and cannot promise, said here rather than discovered later:
 *
 *   `--sea`  uses Node's own single-executable support. The `node` binary is copied and the
 *            panel is appended to it, so the result runs on Windows with nothing installed.
 *            This needs Node 20+ on the machine that BUILDS it, and the Windows `node.exe`
 *            — a Linux node binary cannot be turned into a Windows .exe.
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

function findLexicon() {
  const candidates = [
    path.join(HERE, "data", "lexicon", "fa-words.txt"),
    path.join(HERE, "..", "..", "data", "lexicon", "fa-words.txt"),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

function buildDir() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  copy(path.join(HERE, "server.cjs"), path.join(OUT, "server.cjs"));
  copy(path.join(HERE, "panel.html"), path.join(OUT, "panel.html"));
  copy(path.join(HERE, "start-windows.bat"), path.join(OUT, "start-windows.bat"));
  copy(path.join(HERE, "README-fa.md"), path.join(OUT, "README-fa.md"));

  const lexicon = findLexicon();
  if (lexicon) {
    copy(lexicon, path.join(OUT, "data", "lexicon", "fa-words.txt"));
    console.log(`  lexicon: ${lexicon} → dist/data/lexicon/`);
  } else {
    console.log("  lexicon: not found — the lookup panel will report «unknown» for every word");
  }

  const files = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  })(OUT);
  const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  console.log(`  portable folder: ${files.length} files, ${(bytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`  → ${OUT}`);
}

function buildSea(windowsNode) {
  if (!windowsNode || !fs.existsSync(windowsNode)) {
    console.error("  --sea needs the path to a Windows node.exe (download it from nodejs.org).");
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
  const server = fs.readFileSync(path.join(OUT, "server.cjs"), "utf8");
  fs.writeFileSync(entry, [
    "// Generated: the panel is embedded so the executable is a single file.",
    `const EMBEDDED_PANEL = ${JSON.stringify(panel)};`,
    server
      .replace('const PANEL = path.join(HERE, "panel.html");', "const PANEL = path.join(HERE, \"panel.html\");")
      .replace("res.end(fs.readFileSync(PANEL));", "res.end(EMBEDDED_PANEL);"),
  ].join("\n"), "utf8");

  const seaConfig = path.join(OUT, "sea-config.json");
  fs.writeFileSync(seaConfig, JSON.stringify({ main: entry, output: path.join(OUT, "sea-prep.blob"), disableExperimentalSEAWarning: true }, null, 2));
  execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

  const target = path.join(OUT, `${NAME}.exe`);
  fs.copyFileSync(windowsNode, target);
  execFileSync(process.execPath, [path.join(path.dirname(process.execPath), "node_modules", "postject", "dist", "cli.js"), target, "NODE_SEA_BLOB", path.join(OUT, "sea-prep.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { stdio: "inherit" });
  fs.rmSync(entry, { force: true });
  fs.rmSync(seaConfig, { force: true });
  fs.rmSync(path.join(OUT, "sea-prep.blob"), { force: true });
  console.log(`  executable: ${target} (${(fs.statSync(target).size / 1024 / 1024).toFixed(1)} MB)`);
  console.log("  note: it still needs the data folder for samples; the panel asks for it on first run.");
}

const args = process.argv.slice(2);
if (args.includes("--sea")) {
  buildSea(args[args.indexOf("--sea") + 1]);
} else {
  buildDir();
  console.log("\n  To get a single .exe, run this on a Windows machine with Node 20+:");
  console.log("    node build-exe.cjs --sea C:\\path\\to\\node.exe\n");
}
