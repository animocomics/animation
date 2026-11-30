"use strict";
/**
 * A tar writer, so the whole platform can travel inside one executable.
 *
 * Node ships zlib but not tar, and `tar.exe` is not guaranteed on every Windows box the
 * operator might run this on. ustar is a simple format — 512-byte headers and padded contents
 * — so writing it here is smaller than adding a dependency to a project that builds with
 * `ignore-scripts` and no install step.
 */
const fs = require("fs");
const path = require("path");

function octal(value, length) {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function header(name, size, mode, isDirectory) {
  const block = Buffer.alloc(512, 0);
  block.write(name.slice(0, 100), 0, 100, "utf8");
  block.write(octal(mode, 8), 100, 8, "ascii");
  block.write(octal(0, 8), 108, 8, "ascii");     // uid
  block.write(octal(0, 8), 116, 8, "ascii");     // gid
  block.write(octal(size, 12), 124, 12, "ascii");
  block.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii");      // checksum placeholder
  block.write(isDirectory ? "5" : "0", 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return block;
}

/**
 * Write a tar of `root`, with paths relative to it.
 *
 * Symlinks are followed rather than stored: the archive is consumed by an extractor that
 * writes plain files, and a link to an absolute path on the build machine would be a broken
 * path on the operator's.
 */
function writeTar(root, outFile) {
  const out = fs.openSync(outFile, "w");
  let entries = 0, bytes = 0;
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.isDirectory()) {
        fs.writeSync(out, header(`${rel}/`, 0, 0o755, true));
        entries += 1;
        walk(full, rel);
      } else if (stat.isFile()) {
        const content = fs.readFileSync(full);
        fs.writeSync(out, header(rel, content.length, 0o644, false));
        fs.writeSync(out, content);
        const pad = (512 - (content.length % 512)) % 512;
        if (pad) fs.writeSync(out, Buffer.alloc(pad, 0));
        entries += 1;
        bytes += content.length;
      }
    }
  };
  walk(root, "");
  fs.writeSync(out, Buffer.alloc(1024, 0));
  fs.closeSync(out);
  return { entries, bytes };
}

module.exports = { writeTar };
