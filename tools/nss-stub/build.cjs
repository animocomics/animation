/**
 * Builds the three NSS stand-in libraries described in this directory's README.
 *
 *   node tools/nss-stub/build.cjs [output-dir]      # default: <tmp>/nomreh-nss-stub
 *
 * It shells out to `cc -shared`, so it needs a compiler but no root access. Prints the output
 * directory, which is what `CHROME_LIB_PATH` should point at.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const here = __dirname;
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), "nomreh-nss-stub"));
fs.mkdirSync(out, { recursive: true });

const targets = [
  { file: "libnspr4.so", source: "nspr.c", versionScript: null },
  { file: "libnss3.so", source: "nss.c", versionScript: "nss.ver" },
  { file: "libnssutil3.so", source: "nssutil.c", versionScript: "nssutil.ver" },
];

for (const target of targets) {
  const args = ["-shared", "-fPIC", "-O2", "-o", path.join(out, target.file), path.join(here, target.source), `-Wl,-soname,${target.file}`];
  if (target.versionScript) args.push(`-Wl,--version-script=${path.join(here, target.versionScript)}`);
  execFileSync(process.env.CC || "cc", args, { stdio: "inherit" });
  console.log(`built ${target.file}`);
}

console.log(out);
