#!/usr/bin/env node
/**
 * Check the XML that Gradle reads *before* going near a build machine.
 *
 * `ManifestMerger2$MergeFailureException: Error parsing AndroidManifest.xml` is what a duplicated
 * attribute looks like from a build four minutes into a CI run — no line number, no attribute name,
 * and a queue slot spent to find a typo that a parser finds in a millisecond. The same applies to the
 * resource files and the network-security config, all of which fail the build the same opaque way.
 *
 * This is deliberately not a general XML validator. It checks exactly the two things that break this
 * project's files: well-formedness (a duplicate attribute, a stray tag, an unescaped `&`) and the
 * presence of what the app cannot work without — the launcher activity, INTERNET for the configured
 * AI provider, loopback-only cleartext rules, disabled Android backup, and a label/icon.
 *
 *   node tools/android/check-xml.cjs        # or: npm run mobile:check
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const MANIFEST = path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml");
const RES = path.join(ROOT, "android", "app", "src", "main", "res");

/**
 * A small well-formedness check: it walks the document, tracks open tags, and reports duplicate
 * attributes with the line they are on. Written here rather than pulled in as a dependency because
 * the whole point is that CI should not need a package to catch a typo.
 */
function parse(raw, file) {
  /*
   * Comments and the <?xml …?> declaration are blanked out at the same length, so byte offsets — and
   * therefore the line numbers in the messages — still point at the original file. Without this the
   * declaration itself looks like unescaped text, which is exactly the false alarm that would make
   * this check ignored.
   */
  const blank = (match) => match.replace(/[^\n]/g, " ");
  const text = raw.replace(/<!--[\s\S]*?-->/g, blank).replace(/<\?[\s\S]*?\?>/g, blank);
  const errors = [];
  const stack = [];
  const tagPattern = /<(\/?)([a-zA-Z][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
  let match;
  let consumed = 0;
  while ((match = tagPattern.exec(text))) {
    const between = text.slice(consumed, match.index);
    if (/[<>]/.test(between)) {
      errors.push(`${file}:${lineOf(text, consumed + between.search(/[<>]/))}: unescaped '<' or '>' in text`);
    }
    consumed = tagPattern.lastIndex;
    const [, closing, name, attributes, selfClosing] = match;
    if (closing) {
      const last = stack.pop();
      if (!last) errors.push(`${file}:${lineOf(text, match.index)}: </${name}> closes nothing`);
      else if (last.name !== name) errors.push(`${file}:${lineOf(text, match.index)}: </${name}> closes <${last.name}>`);
      continue;
    }
    const seen = new Map();
    const attributePattern = /([\w.:-]+)\s*=\s*"([^"]*)"/g;
    let attribute;
    while ((attribute = attributePattern.exec(attributes))) {
      const key = attribute[1];
      if (seen.has(key)) {
        errors.push(`${file}:${lineOf(text, match.index + match[0].indexOf(key))}: duplicate attribute "${key}" (also on line ${lineOf(text, match.index + match[0].indexOf(seen.get(key)))})`);
      }
      seen.set(key, seen.has(key) ? seen.get(key) : match.index + match[0].indexOf(key));
    }
    if (!selfClosing) stack.push({ name, line: lineOf(text, match.index) });
  }
  const stray = text.slice(consumed).match(/[<>]/);
  if (stray) errors.push(`${file}:${lineOf(text, consumed + stray.index)}: unescaped '<' or '>' after the last tag`);
  for (const open of stack) errors.push(`${file}:${open.line}: <${open.name}> is never closed`);
  return errors;
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

function main() {
  const files = [MANIFEST];
  const walk = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const name of fs.readdirSync(directory)) {
      const absolute = path.join(directory, name);
      if (fs.statSync(absolute).isDirectory()) walk(absolute);
      else if (name.endsWith(".xml")) files.push(absolute);
    }
  };
  walk(RES);

  let errors = [];
  for (const file of files) errors = errors.concat(parse(fs.readFileSync(file, "utf8"), path.relative(ROOT, file)));

  /* The things the app cannot work without, checked by name so a refactor cannot quietly drop one. */
  const manifest = fs.readFileSync(MANIFEST, "utf8");
  const required = [
    ['<uses-permission android:name="android.permission.INTERNET" />', "the local platform cannot contact the selected AI provider"],
    ['android:exported="true"', "the launcher activity must be exported or Android will not start it"],
    ['<category android:name="android.intent.category.LAUNCHER" />', "the app would not appear in the launcher"],
    ["@xml/network_security_config", "loopback-only cleartext rules for the embedded server are not applied"],
    ['android:allowBackup="false"', "the on-device database and API key must not be copied into Android cloud backups"],
    ['android:usesCleartextTraffic="false"', "public cleartext must remain disabled; only explicit loopback entries may use HTTP"],
  ];
  for (const [needle, why] of required) {
    if (!manifest.includes(needle)) errors.push(`android/app/src/main/AndroidManifest.xml: missing ${needle} — ${why}`);
  }
  if (!/android:label="[^"]+"/.test(manifest)) errors.push("android/app/src/main/AndroidManifest.xml: no android:label: the app has no name in the launcher");
  if (!/android:icon="[^"]+"/.test(manifest)) errors.push("android/app/src/main/AndroidManifest.xml: no android:icon");

  const network = path.join(RES, "xml", "network_security_config.xml");
  if (!fs.existsSync(network)) {
    errors.push("res/xml/network_security_config.xml is missing: a school's own http server would show a blank page");
  } else {
    const config = fs.readFileSync(network, "utf8");
    if (!/<base-config cleartextTrafficPermitted="false"/.test(config)) {
      errors.push("res/xml/network_security_config.xml: the base config must keep cleartext off, or https is optional everywhere");
    }
    if (!/<domain-config cleartextTrafficPermitted="true"/.test(config)) {
      errors.push("res/xml/network_security_config.xml: no domain-config allows cleartext, so the embedded loopback server cannot be reached");
    }
    if (!config.includes('<domain includeSubdomains="false">127.0.0.1</domain>')) {
      errors.push("res/xml/network_security_config.xml: 127.0.0.1 must be explicitly allowed for the server inside the app");
    }
  }

  /* The strings and styles the manifest points at, by name. */
  const strings = path.join(RES, "values", "strings.xml");
  if (fs.existsSync(strings)) {
    const content = fs.readFileSync(strings, "utf8");
    for (const name of ["app_name", "title_activity_main"]) {
      if (!new RegExp(`name="${name}"`).test(content)) errors.push(`res/values/strings.xml: @string/${name} is referenced but not defined`);
    }
  } else {
    errors.push("res/values/strings.xml is missing");
  }

  if (errors.length) {
    for (const error of errors) console.error(`  FAIL  ${error}`);
    console.error(`\n${errors.length} problem(s) in the Android XML. Gradle would fail with a message that does not name them.`);
    process.exit(1);
  }
  console.log(`android XML: ${files.length} file(s) well-formed, manifest and network config carry what the app needs`);
}

try {
  main();
} catch (error) {
  console.error(error.message || error);
  process.exit(1);
}
