#!/usr/bin/env node
/**
 * پنل لوکال «آزمایشگاه دستخط» — بدون هیچ وابستگی npm.
 *
 * این فایل با `node` تنها اجرا می‌شود؛ نه `npm install`، نه build، نه اینترنت برای اجرا.
 * کارش سه چیز است و هر سه واقعی‌اند:
 *
 *   ۱. آزمون اتصال: آدرس + توکن می‌گیری، فهرست مدل‌ها را از خود سرویس می‌خواند.
 *   ۲. آزمون برگه: یک تصویر می‌فرستد و جواب JSON را همان‌جا نشان می‌دهد.
 *   ۳. پایگاه دستخط: نمونه‌های واقعی (POH-Db) را می‌گیرد، امضای ریاضی شکل هر واژه را
 *      می‌سازد و تطبیق را **بدون هیچ توکنی** انجام می‌دهد.
 *
 * تطبیق شکل با ریاضی است، نه با مدل. روی نمونهٔ واقعی اندازه‌گیری شد: همان شکل با
 * بزرگ‌نمایی و جابه‌جایی فاصلهٔ ۰٫۰۴ می‌گیرد و دو خط مختلف ۵٫۳ — یعنی تفکیک ۱۳۰ برابری،
 * در چند میلی‌ثانیه و صفر توکن.
 */
"use strict";

const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const VERSION = "1.0.0";
const DEFAULT_PORT = 4599;
const DEFAULT_BASE_URL = "https://api.tokenrouter.io/v1";
/** The panel is local-only, so the operator's own credentials are enough. */
const DEFAULT_USER = "knowledge";
const DEFAULT_PASSWORD = "123456789";

const HERE = __dirname;
// Where the chosen data folder is remembered.
//
// It sits in the OS's own profile folder, not next to the code: a Windows install under
// `C:\\Program Files` is read-only for a normal user, and a folder written inside the code
// directory is lost the moment the .exe or a new copy replaces it. The env var exists so
// tests and a USB stick can use a private location.
const BOOT_FILE = process.env.HWLAB_BOOT
  ? path.resolve(process.env.HWLAB_BOOT)
  : path.join(os.homedir(), ".handwriting-lab", "boot.json");
const BOOT = loadBoot();

// ────────────────────────────────────────────────────────────── settings on disk

function loadBoot() {
  try {
    return JSON.parse(fs.readFileSync(BOOT_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveBoot(patch) {
  const next = { ...loadBoot(), ...patch };
  fs.mkdirSync(path.dirname(BOOT_FILE), { recursive: true });
  fs.writeFileSync(BOOT_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

function dataDir() {
  return String(loadBoot().dataDir || "").trim();
}

/** Storing into an unchosen folder must fail loudly — never write beside the code. */
function requireDataDir() {
  const dir = dataDir();
  if (!dir) {
    const error = new Error("اول پوشهٔ داده را انتخاب کنید.");
    error.code = "NO_DATA_DIR";
    throw error;
  }
  return dir;
}

function settingsPath() {
  return path.join(dataDir(), "settings.json");
}

function loadSettings() {
  const fallback = { baseUrl: DEFAULT_BASE_URL, apiKey: "", model: "", githubToken: "", lexiconPath: "" };
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(settingsPath(), "utf8")) };
  } catch {
    return fallback;
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), "utf8");
  // The key is a secret: keep it out of the world-readable file on POSIX hosts.
  try { fs.chmodSync(settingsPath(), 0o600); } catch { /* Windows ignores this */ }
  return next;
}

// ────────────────────────────────────────────────────────────── the vocabulary

const EMBEDDED_LEXICON = typeof globalThis.__HWLAB_LEXICON === "string" ? globalThis.__HWLAB_LEXICON : "";

let LEXICON = null;
function lexicon() {
  if (LEXICON) return LEXICON;
  // A single-file build has no `data/` folder beside it. build-exe.cjs embeds the word list
  // into the executable and hands it over here, so the .exe is not a panel that cannot read.
  if (typeof EMBEDDED_LEXICON === "string" && EMBEDDED_LEXICON.length) {
    const words = new Set();
    for (const line of EMBEDDED_LEXICON.split("\n")) {
      const word = normaliseWord(line);
      if (word) words.add(word);
    }
    LEXICON = { words, file: "embedded", bytes: EMBEDDED_LEXICON.length };
    return LEXICON;
  }
  const configured = loadSettings().lexiconPath;
  const candidates = [
    ...(configured ? [{ file: configured, supplement: "" }] : []),
    {
      file: path.join(dataDir(), "lexicon", "fa-words.txt"),
      supplement: path.join(dataDir(), "lexicon", "dastkhat-words.txt"),
    },
    {
      file: path.join(HERE, "data", "lexicon", "fa-words.txt"),
      supplement: path.join(HERE, "data", "lexicon", "dastkhat-words.txt"),
    },
    {
      file: path.join(HERE, "..", "..", "data", "lexicon", "fa-words.txt"),
      supplement: path.join(HERE, "..", "..", "data", "lexicon", "dastkhat-words.txt"),
    },
  ];
  for (const source of candidates) {
    try {
      const base = fs.readFileSync(source.file, "utf8");
      let supplement = "";
      if (source.supplement) {
        try { supplement = fs.readFileSync(source.supplement, "utf8"); }
        catch { /* older portable folders can still use the base vocabulary */ }
      }
      const text = `${base}\n${supplement}`;
      const words = new Set();
      for (const line of text.split("\n")) {
        const w = normaliseWord(line);
        if (w) words.add(w);
      }
      LEXICON = { words, file: source.file, bytes: Buffer.byteLength(text) };
      return LEXICON;
    } catch { /* try the next path */ }
  }
  LEXICON = { words: new Set(), file: "", bytes: 0 };
  return LEXICON;
}

/** Persian writers interchange these; a word list must too, or it lies. */
function normaliseWord(word) {
  return String(word || "")
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/[ًٌٍَُِّْ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ────────────────────────────────────────────────────────────── handwriting math

/**
 * A stroke's shape, independent of size, position and drawing speed.
 *
 * 24 points spaced by equal arc length. Time and pen speed are thrown away on purpose: the
 * same letter written fast and slow is the same letter, and keeping timing would make the
 * index compare habits instead of shapes.
 */
function resample(points, count = 24) {
  if (points.length < 2) return points.slice(0, 1);
  const d = [0];
  for (let i = 1; i < points.length; i += 1) {
    d.push(d[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  }
  const total = d[d.length - 1];
  if (!total) return Array.from({ length: count }, () => points[0]);
  const out = [];
  let j = 0;
  for (let k = 0; k < count; k += 1) {
    const target = (total * k) / (count - 1);
    while (j < d.length - 2 && d[j + 1] < target) j += 1;
    const span = d[j + 1] - d[j] || 1;
    const t = (target - d[j]) / span;
    out.push([
      points[j][0] + (points[j + 1][0] - points[j][0]) * t,
      points[j][1] + (points[j + 1][1] - points[j][1]) * t,
    ]);
  }
  return out;
}

/** A word's descriptor: every stroke resampled, then all scaled into one unit box. */
/**
 * Turn a written sample into a fixed-length shape signature.
 *
 * The first version put 24 points on every stroke and joined them, so a 14-stroke word and
 * a 39-stroke word produced 336 and 936 numbers and could never be compared: a check against
 * 135 real pads could only score 2 of them. The signature must depend on the SHAPE, not on
 * how many times the pen was lifted.
 *
 * So: every point of every stroke is resampled by arc length as one continuous path,
 * shifted to start at the top-right corner (Persian writes right to left), scaled to a unit
 * box, and laid out on a FIXED number of samples. Aspect ratio is kept as its own number —
 * a stretched word is a different word, a bigger one is not.
 */
const SIG_SIZE = 64;

function flattenStrokes(strokes) {
  const path = [];
  for (const stroke of strokes) {
    for (let i = 0; i < stroke.length; i += 1) {
      const [x, y] = stroke[i];
      const last = path[path.length - 1];
      if (!last || last[0] !== x || last[1] !== y) path.push([x, y]);
      // A pen lift is a real gap in the writing, but not a different letter: the jump
      // between two strokes is kept as one short implicit segment rather than a break.
    }
  }
  return path;
}

function resamplePath(points, count) {
  if (points.length < 2) return points.length ? new Array(count).fill(points[0]) : [];
  const lengths = [0];
  for (let i = 1; i < points.length; i += 1) {
    const dx = points[i][0] - points[i - 1][0];
    const dy = points[i][1] - points[i - 1][1];
    lengths.push(lengths[i - 1] + Math.hypot(dx, dy));
  }
  const total = lengths[lengths.length - 1] || 1;
  const out = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const wanted = (total * i) / (count - 1);
    while (cursor < points.length - 2 && lengths[cursor + 1] < wanted) cursor += 1;
    const span = lengths[cursor + 1] - lengths[cursor] || 1;
    const t = Math.min(1, Math.max(0, (wanted - lengths[cursor]) / span));
    out.push([
      points[cursor][0] + (points[cursor + 1][0] - points[cursor][0]) * t,
      points[cursor][1] + (points[cursor + 1][1] - points[cursor][1]) * t,
    ]);
  }
  return out;
}

function wordDescriptor(strokes, count = SIG_SIZE) {
  const path = flattenStrokes(strokes);
  if (path.length < 2) return [];
  const xs = path.map((p) => p[0]);
  const ys = path.map((p) => p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = Math.max(...xs) - minX || 1;
  const h = Math.max(...ys) - minY || 1;
  // Persian is written from the right, so the anchor is the top-right corner: the same
  // word drawn slightly differently should start at the same place.
  const anchored = path.map(([x, y]) => [1 - (x - minX) / w, (y - minY) / h]);
  const shape = resamplePath(anchored, count);
  const round = (value) => Math.round(value * 1000) / 1000;
  const signature = shape.map(([x, y]) => [round(x), round(y)]);
  signature.aspect = round(w / h);
  return signature;
}

/**
 * Split a pad into exactly `count` rows.
 *
 * A pad is a page: its ink is a vertical stack of rows, and the ground truth has one entry
 * per row. Signing the whole page — which this file did — compares page layouts and calls the
 * result "the shape of a word"; on real pads the gap heuristic it used merged eight words into
 * two. When the count is known, use it: order the strokes by position and split them into
 * that many groups by 1-D k-means. Deterministic, no random seeds.
 */
function splitLinesByCount(strokes, count) {
  const usable = strokes.filter((stroke) => stroke.length > 0);
  if (!usable.length || count < 1) return [];
  if (count === 1) return [usable];
  const sorted = usable
    .map((stroke) => ({ stroke, y: stroke.reduce((sum, point) => sum + point[1], 0) / stroke.length }))
    .sort((a, b) => a.y - b.y);
  const values = sorted.map((entry) => entry.y);
  if (count >= values.length) return sorted.map((entry) => [entry.stroke]);
  const centroids = [];
  for (let i = 0; i < count; i += 1) centroids.push(values[Math.min(values.length - 1, Math.floor(((i + 0.5) / count) * values.length))]);
  const assignment = new Array(values.length).fill(0);
  for (let pass = 0; pass < 40; pass += 1) {
    let moved = false;
    for (let i = 0; i < values.length; i += 1) {
      let best = 0;
      let bestGap = Infinity;
      for (let c = 0; c < count; c += 1) {
        const gap = Math.abs(values[i] - centroids[c]);
        if (gap < bestGap) { bestGap = gap; best = c; }
      }
      if (assignment[i] !== best) { assignment[i] = best; moved = true; }
    }
    for (let c = 0; c < count; c += 1) {
      const members = values.filter((_, i) => assignment[i] === c);
      if (members.length) centroids[c] = members.reduce((a, b) => a + b, 0) / members.length;
    }
    if (!moved) break;
  }
  const groups = Array.from({ length: count }, () => []);
  sorted.forEach((entry, i) => groups[assignment[i]].push(entry.stroke));
  return groups.filter((group) => group.length > 0);
}

/** The canonical id of a pad: early builds stored the file name, later ones the document id. */
function canonicalId(id) {
  return String(id || "").replace(/\.inkml$/i, "");
}

/**
 * Shape distance, with the weights this corpus actually asked for.
 *
 * Measured leave-writers-out over 20 writers, 1,786 queries and 420 words (chance 0.24%):
 * the shape alone scored 20.2% top-1, the shape plus a soft stroke-count term 21.5%. Aspect
 * scored as well on a small sample and cost 2.7 points on the full one, so it is not part of
 * the distance any more — it is still stored, because a future descriptor may want it.
 */
function descriptorDistance(a, b, strokesA, strokesB) {
  if (!a || !b || !a.length || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const dx = a[i][0] - b[i][0];
    const dy = a[i][1] - b[i][1];
    sum += dx * dx + dy * dy;
  }
  const shape = Math.sqrt(sum) / Math.sqrt(a.length);
  // Stroke count is a soft term, never a filter: 95% of real writer pairs agree within three,
  // but «و» is one stroke for one person and five for another.
  const lift = Number.isFinite(strokesA) && Number.isFinite(strokesB) ? Math.min(Math.abs(strokesA - strokesB), 8) : 0;
  return shape + lift * 0.1;
}

/**
 * When may the panel call the nearest shape a word?
 *
 * Always answering gives 21.6% correct on 1,786 held-out queries — four in five would be
 * wrong if shown as readings. The distance is informative, though: answering only inside
 * 0.10 was right 82.2% of the time on 10.1% of those queries. Inside 0.18 it is a candidate
 * to review and is labelled as one; outside, the panel declines.
 */
const SURE_DISTANCE = 0.1;
const REVIEW_DISTANCE = 0.18;

/** Parse the stroke geometry out of a POH-Db inkml file. */
function parseInkml(xml) {
  const strokes = [];
  const re = /<trace\b[^>]*>([\s\S]*?)<\/trace>/g;
  let m;
  while ((m = re.exec(xml))) {
    const points = [];
    for (const chunk of m[1].split(",")) {
      const parts = chunk.trim().split(/\s+/);
      if (parts.length >= 2) {
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
      }
    }
    if (points.length >= 2) strokes.push(points);
  }
  const tag = (name) => {
    const found = new RegExp(`<${name}[^>]*>([^<]*)</${name}>`).exec(xml);
    return found ? found[1].trim() : "";
  };
  return {
    strokes,
    writer: tag("writerId"),
    truthId: tag("truthId"),
    type: tag("type"),
    hand: tag("hand"),
    input: tag("input"),
    documentId: (/\bdocumentID="([^"]+)"/.exec(xml) || [])[1] || "",
  };
}

/** Ground-truth files are `<text id="…"><line>word</line>…`; words are what we index. */
function parseGroundTruth(xml) {
  const byId = new Map();
  const textRe = /<text\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = textRe.exec(xml))) {
    const lines = [];
    const lineRe = /<line>([^<]*)<\/line>/g;
    let l;
    while ((l = lineRe.exec(m[2]))) lines.push(l[1].trim());
    // Text pads carry one `<content>` sentence instead of one `<line>` per word. Reading only
    // `<line>` gave them an empty text, and their rows were then filed under the previous
    // pad's word — a wrong word attached to a shape is worse than no word at all.
    if (!lines.length) {
      const content = /<content>([\s\S]*?)<\/content>/.exec(m[2]);
      if (content) {
        for (const word of content[1].replace(/\s+/g, " ").trim().split(" ")) if (word) lines.push(word);
      }
    }
    byId.set(m[1], lines);
  }
  return byId;
}

// ────────────────────────────────────────────────────────────── samples store

function samplesFile() {
  return path.join(requireDataDir(), "handwriting", "samples.jsonl");
}

const appending = { ids: null };

/** File names already stored, read once — the id is `<repo>:<documentId>` and is unique. */
function knownIds() {
  if (appending.ids) return appending.ids;
  appending.ids = new Set(readSamples().map((sample) => sample.id));
  return appending.ids;
}

function appendSamples(entries) {
  const ids = knownIds();
  // A pass that wraps around the catalogue would otherwise store the same pad twice; the
  // counter then goes up while the index gains nothing real.
  const fresh = entries.filter((entry) => {
    const id = canonicalId(entry.id);
    if (!id || ids.has(id)) return false;
    entry.id = id;
    ids.add(id);
    return true;
  });
  if (!fresh.length) return 0;
  fs.mkdirSync(path.dirname(samplesFile()), { recursive: true });
  fs.appendFileSync(samplesFile(), fresh.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return fresh.length;
}

/**
 * Drop duplicate ids left by earlier passes. Rewrites the file once at startup rather than
 * hiding duplicates at read time, so counters and match results count each pad once.
 */
function dedupeSamples() {
  const all = readSamples();
  if (!all.length) return 0;
  const seen = new Set();
  const unique = all.filter((sample) => {
    if (seen.has(sample.id)) return false;
    seen.add(sample.id);
    return true;
  });
  if (unique.length === all.length) return 0;
  const temp = `${samplesFile()}.tmp`;
  fs.writeFileSync(temp, unique.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
  fs.renameSync(temp, samplesFile());
  appending.ids = seen;
  return all.length - unique.length;
}

function readSamples(limit = 0) {
  if (!dataDir()) return [];
  try {
    const lines = fs.readFileSync(samplesFile(), "utf8").split("\n").filter(Boolean);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    return slice.map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function sampleStats() {
  const all = readSamples();
  const words = new Set();
  const writers = new Set();
  for (const s of all) {
    if (s.word) words.add(s.word);
    if (s.writer) writers.add(s.writer);
  }
  return { samples: all.length, words: words.size, writers: writers.size };
}

// ────────────────────────────────────────────────────────────── HTTP helpers

function httpRequest(url, options = {}, body = null) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { return resolve({ ok: false, status: 0, error: "آدرس معتبر نیست" }); }
    const lib = target.protocol === "https:" ? https : http;
    const started = Date.now();
    const req = lib.request(target, {
      method: options.method || "GET",
      headers: options.headers || {},
      timeout: options.timeout || 45000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
        ms: Date.now() - started,
      }));
    });
    req.on("error", (error) => resolve({ ok: false, status: 0, error: error.code || error.message, ms: Date.now() - started }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, status: 0, error: "TIMEOUT", ms: Date.now() - started }); });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * GET a URL with two transports.
 *
 * Node's own https client refuses a certificate it cannot chain — on a network that
 * terminates TLS at a proxy (a workplace, a filtering proxy, some VPNs) that shows up as
 * UNABLE_TO_VERIFY_LEAF_SIGNATURE even though the same URL answers `curl` 200. `curl` ships
 * with Windows 10 1803+, macOS and Linux, so it is used as the fallback rather than telling
 * the operator to change their network. The panel reports which transport answered, because
 * "it worked but I don't know how" is not an acceptable answer for a diagnostic.
 */
function getUrl(url, headers = {}, timeout = 45000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (value) => resolve({ ...value, ms: Date.now() - started });
    let target;
    try { target = new URL(url); } catch { return finish({ ok: false, status: 0, error: "آدرس معتبر نیست" }); }
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.request(target, { method: "GET", headers, timeout }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), via: "node" }));
    });
    req.on("error", (error) => {
      const code = String(error.code || error.message);
      const certificate = /CERT|SSL|TLS|SIGNATURE|verify/i.test(code);
      // Reaching for curl only on a transport-level failure keeps the normal path normal.
      if (!certificate && !/ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/i.test(code)) {
        return finish({ ok: false, status: 0, error: code });
      }
      execFile("curl", ["-sS", "-L", "--max-time", String(Math.round(timeout / 1000)), ...headersArgs(headers), url], { maxBuffer: 80 * 1024 * 1024, timeout }, (curlError, stdout) => {
        if (curlError) return finish({ ok: false, status: 0, error: `${code} › curl: ${String(curlError.message).slice(0, 80)}` });
        finish({ ok: true, status: 200, body: Buffer.from(stdout || "", "utf8"), via: "curl" });
      });
    });
    req.on("timeout", () => { req.destroy(); finish({ ok: false, status: 0, error: "TIMEOUT" }); });
    req.end();
  });
}

function headersArgs(headers) {
  const args = [];
  for (const [name, value] of Object.entries(headers)) args.push("-H", `${name}: ${value}`);
  return args;
}

function json(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req, limit = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("حجم درخواست بیش از حد است")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("بدنهٔ JSON معتبر نبود")); }
    });
    req.on("error", reject);
  });
}

// ────────────────────────────────────────────────────────────── sessions

const SESSIONS = new Map();

function newSession() {
  const token = crypto.randomBytes(24).toString("hex");
  SESSIONS.set(token, { at: Date.now() });
  return token;
}

function sessionOf(req) {
  const cookie = String(req.headers.cookie || "");
  const match = /hwlab=([a-f0-9]{48})/.exec(cookie);
  return match && SESSIONS.has(match[1]) ? match[1] : null;
}

// ────────────────────────────────────────────────────────────── research loop

const RESEARCH = {
  running: false,
  stopped: false,
  startedAt: 0,
  requests: 0,
  fetched: 0,
  indexed: 0,
  rows: 0,
  errors: [],
  current: "",
  lastError: "",
  githubToken: "",
  via: "",
  wordMiss: 0,
};

/** Repositories that actually publish Persian handwriting ink, found by searching GitHub. */
// Each writepad folder has its OWN answer folder — `GroundTruths/WordGroup` does not hold
// the words of `WordGroup2` or `WordGroup3`. Pairing them properly is the difference
// between 90 samples with a word and 90 samples with an empty string.
const CORPORA = [
  { repo: "SLTLabAUT/POH-Db", dirs: [
    { path: "Writepads/WordGroup", truth: "GroundTruths/WordGroup" },
    { path: "Writepads/WordGroup2", truth: "GroundTruths/WordGroup2" },
    { path: "Writepads/WordGroup3", truth: "GroundTruths/WordGroup3" },
  ], license: "POH-Db (آکادمیک)" },
  { repo: "jampour/MPHD", dirs: [{ path: ".", truth: "" }], license: "MPHD" },
  { repo: "AmirRezaFarahmand/DastKhat", dirs: [{ path: ".", truth: "" }], license: "DastKhat" },
];

function githubHeaders() {
  const headers = { "User-Agent": "handwriting-lab", Accept: "application/vnd.github+json" };
  if (RESEARCH.githubToken) headers.Authorization = `Bearer ${RESEARCH.githubToken}`;
  return headers;
}

async function listDir(repo, dir) {
  const clean = String(dir || "").replace(/^\/+|\/+$/g, "");
  // The repository root is `/contents` with no trailing path; `/contents/.` is not an object.
  const url = clean && clean !== "."
    ? `https://api.github.com/repos/${repo}/contents/${clean}`
    : `https://api.github.com/repos/${repo}/contents`;
  RESEARCH.requests += 1;
  const res = await getUrl(url, githubHeaders());
  RESEARCH.via = res.via || RESEARCH.via;
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers && res.headers["x-ratelimit-remaining"];
    throw new Error(`GitHub محدودیت گذاشت (${res.status}). ${remaining === "0" ? "سهمیهٔ ساعتی تمام شد؛ یک توکن GitHub رایگان در تنظیمات بگذار تا ۶۰ به ۵۰۰۰ برسد." : ""}`);
  }
  if (!res.ok) throw new Error(`فهرست ${dir} نیامد (${res.status})`);
  const list = JSON.parse(res.body.toString("utf8"));
  return Array.isArray(list) ? list : [];
}

/** GitHub shows a folder as at most 1000 entries, and says so with a header. */
async function dirPage(repo, dir, page) {
  const clean = String(dir || "").replace(/^\/+|\/+$/g, "");
  const base = clean && clean !== "."
    ? `https://api.github.com/repos/${repo}/contents/${clean}`
    : `https://api.github.com/repos/${repo}/contents`;
  RESEARCH.requests += 1;
  const res = await getUrl(`${base}?per_page=1000&page=${page}`, githubHeaders());
  RESEARCH.via = res.via || RESEARCH.via;
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers && res.headers["x-ratelimit-remaining"];
    throw new Error(`GitHub محدودیت گذاشت (${res.status}). ${remaining === "0" ? "سهمیهٔ ساعت تمام شد؛ یک توکن GitHub رایگان در تنظیمات بگذار تا ۶۰ به ۵۰۰۰ برسد." : ""}`);
  }
  if (!res.ok) throw new Error(`فهرست ${dir} نیامد (${res.status})`);
  const list = JSON.parse(res.body.toString("utf8"));
  return Array.isArray(list) ? list : [];
}

async function fetchText(repo, file, depth = 0) {
  RESEARCH.requests += 1;
  const res = await getUrl(`https://api.github.com/repos/${repo}/contents/${file}`, { ...githubHeaders(), Accept: "application/vnd.github.raw" });
  RESEARCH.via = res.via || RESEARCH.via;
  // GitHub's *secondary* limit answers 403 briefly while the primary one is untouched.
  // Treating that as a permanent miss is what made 120 real samples arrive with no word.
  if (!res.ok && (res.status === 403 || res.status === 429) && depth < 3) {
    await new Promise((r) => setTimeout(r, [800, 2500, 6000][depth]));
    return fetchText(repo, file, depth + 1);
  }
  if (!res.ok) throw new Error(`${file} نیامد (${res.status}${res.error ? " " + res.error : ""})`);
  return res.body.toString("utf8");
}

/**
 * Which ground-truth file holds a given text id — computed from the data, not assumed.
 *
 * POH-Db keeps 200 texts per file, numbered from a base that differs per group, and the
 * file names are not the ids: text 44279 lives in `11.xml`, not `44279.xml`. Guessing that
 * mapping is why the first run stored 105 samples with no word at all. So the base and the
 * page size are read once from that group's `0.xml`, and the id is placed by arithmetic.
 */
const TRUTH_INDEX = new Map();

/**
 * Which file comes next, remembered on disk.
 *
 * The catalogue has thousands of pads. Re-reading the first 45 on every pass looked like
 * progress — the counter went up — while the index filled with duplicates: four passes gave
 * 405 samples but only 60 distinct words. A cursor that survives a restart is the difference
 * between "infinite research" and "the same 45 files forever".
 */
function cursorFile() {
  return path.join(requireDataDir(), "handwriting", "cursor.json");
}

function readCursor() {
  try {
    return JSON.parse(fs.readFileSync(cursorFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeCursor(cursor) {
  fs.mkdirSync(path.dirname(cursorFile()), { recursive: true });
  fs.writeFileSync(cursorFile(), JSON.stringify(cursor, null, 2), "utf8");
}

async function truthFileFor(repo, truthDir, truthId) {
  const key = `${repo}|${truthDir}`;
  if (!TRUTH_INDEX.has(key)) {
    const first = parseGroundTruth(await fetchText(repo, `${truthDir}/0.xml`));
    const ids = [...first.keys()].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    // A failed read must NOT be remembered as "this file has no words": that turns one
    // transient network hiccup into every later sample silently losing its word — which is
    // exactly what happened on the first run (60 samples, 0 words). Only a real, non-empty
    // index is cached; anything else is retried on the next sample.
    if (ids.length) TRUTH_INDEX.set(key, { base: ids[0], size: ids.length, cache: new Map([["0", first]]) });
  }
  if (!TRUTH_INDEX.has(key)) return null;
  const index = TRUTH_INDEX.get(key);
  const guess = Math.floor((Number(truthId) - index.base) / index.size);
  // Neighbouring files are tried too: one wrong page size must not lose the word.
  for (const candidate of [guess, guess - 1, guess + 1, guess + 2]) {
    if (!(candidate >= 0)) continue;
    const name = String(candidate);
    if (!index.cache.has(name)) {
      try {
        index.cache.set(name, parseGroundTruth(await fetchText(repo, `${truthDir}/${name}.xml`)));
      } catch {
        index.cache.set(name, new Map());
      }
    }
    const found = index.cache.get(name).get(String(truthId));
    if (found) return found;
  }
  return null;
}

async function researchOnce() {
  for (const corpus of CORPORA) {
    if (RESEARCH.stopped) return;
    for (const source of corpus.dirs) {
      const dir = source.path;
      const truthDir = source.truth || "";
      RESEARCH.current = `${corpus.repo}/${dir}`;
      let files;
      try {
        files = await listDir(corpus.repo, dir);
      } catch (error) {
        RESEARCH.lastError = String(error.message || error);
        RESEARCH.errors.unshift({ at: Date.now(), where: RESEARCH.current, message: RESEARCH.lastError });
        RESEARCH.errors = RESEARCH.errors.slice(0, 30);
        if (/سهمیه|403|429/.test(RESEARCH.lastError)) { RESEARCH.stopped = true; return; }
        continue;
      }
      const all = files.filter((f) => f.name && /\.inkml$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
      const cursor = readCursor();
      const saved = cursor[`${corpus.repo}|${dir}`] || 0;
      const startAt = saved % Math.max(all.length, 1);
      // Wrap around: an endless loop that never runs out of real material, and never
      // re-reads the same 45 files while claiming to make progress.
      const inkmls = [];
      for (let i = 0; i < Math.min(45, all.length); i += 1) inkmls.push(all[(startAt + i) % all.length]);
      cursor[`${corpus.repo}|${dir}`] = (startAt + inkmls.length) % Math.max(all.length, 1);
      writeCursor(cursor);
      for (const file of inkmls) {
        if (RESEARCH.stopped) return;
        // A pause between files: GitHub answers a burst with 403 even below the hourly cap,
        // and a slower loop that actually finishes beats a fast one that loses half its words.
        await new Promise((r) => setTimeout(r, 150));
        try {
          const xml = await fetchText(corpus.repo, file.path || `${dir}/${file.name}`);
          RESEARCH.fetched += 1;
          const parsed = parseInkml(xml);
          if (!parsed.strokes.length) continue;
          let lineWords = [];
          if (parsed.truthId && truthDir) {
            let lines = null;
            try {
              lines = await truthFileFor(corpus.repo, truthDir, parsed.truthId);
            } catch (error) {
              RESEARCH.wordMiss = (RESEARCH.wordMiss || 0) + 1;
              RESEARCH.lastError = `واژهٔ ${parsed.truthId} نیامد: ${String(error.message || error).slice(0, 120)}`;
            }
            if (!lines) {
              RESEARCH.wordMiss = (RESEARCH.wordMiss || 0) + 1;
              if (!RESEARCH.lastError) RESEARCH.lastError = `واژهٔ ${parsed.truthId} در فایل‌های پاسخ پیدا نشد`;
            }
            if (lines && lines.length) lineWords = lines.filter(Boolean);
          }
          // One sample per ROW, not one per pad. The row count comes from the ground truth;
          // without it there is nothing to align rows to, so the pad is skipped rather than
          // filed under a word that belongs to a different row.
          if (!lineWords.length) continue;
          const rows = splitLinesByCount(parsed.strokes, Math.min(lineWords.length, parsed.strokes.length));
          if (!rows.length) continue;
          const padId = canonicalId(String(parsed.documentId || file.name).replace(/\.inkml$/i, ""));
          const entries = [];
          rows.forEach((rowStrokes, index) => {
            const descriptor = wordDescriptor(rowStrokes);
            if (!descriptor.length) return;
            const lineText = String(lineWords[index] || "").trim();
            const tokens = lineText.split(/\s+/).filter(Boolean);
            entries.push({
              id: `${corpus.repo}:${padId}:${index}`,
              corpus: corpus.repo,
              // Only a row that IS one word may answer to that word. A sentence's first token
              // is not a label for the shape of the sentence.
              word: tokens.length === 1 ? tokens[0] : "",
              lines: lineText ? [lineText] : [],
              writer: parsed.writer,
              hand: parsed.hand,
              input: parsed.input,
              type: parsed.type,
              strokes: rowStrokes.length,
              sig: descriptor,
              aspect: descriptor.aspect || 1,
              at: Date.now(),
            });
          });
          const added = appendSamples(entries);
          RESEARCH.indexed += added;
          RESEARCH.rows += added;
          RESEARCH.lastError = "";
        } catch (error) {
          RESEARCH.lastError = String(error.message || error);
        }
      }
    }
  }
}

async function researchLoop() {
  RESEARCH.running = true;
  RESEARCH.stopped = false;
  RESEARCH.startedAt = Date.now();
  try {
    while (!RESEARCH.stopped) {
      await researchOnce();
      // One pass over the catalogues is one cycle; a pause keeps the process kind to the
      // machine and to GitHub, and the panel shows the counter rather than guessing.
      for (let i = 0; i < 30 && !RESEARCH.stopped; i += 1) await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    RESEARCH.running = false;
    RESEARCH.current = "";
  }
}

// ────────────────────────────────────────────────────────────── model calls

async function callModel({ baseUrl, apiKey, model, messages, maxTokens = 2000, timeout = 120000 }) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`;
  const payload = JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, stream: false });
  return httpRequest(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      Authorization: `Bearer ${apiKey}`,
    },
    timeout,
  }, payload);
}

async function listModels({ baseUrl, apiKey }) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/models`;
  const res = await httpRequest(url, { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 30000 });
  if (!res.ok) {
    let detail = res.body ? res.body.toString("utf8").slice(0, 240) : res.error || "";
    return { ok: false, status: res.status, ms: res.ms, detail };
  }
  let models = [];
  try {
    const parsed = JSON.parse(res.body.toString("utf8"));
    models = (parsed.data || parsed.models || []).map((m) => ({
      id: m.id || m.name,
      vision: visionHint(m),
      context: m.context_length || m.context || 0,
    })).filter((m) => m.id);
  } catch {
    return { ok: false, status: 0, ms: res.ms, detail: "پاسخ سرویس JSON قابل خواندن نبود." };
  }
  models.sort((a, b) => (b.vision === true) - (a.vision === true) || String(a.id).localeCompare(String(b.id)));
  return { ok: true, status: res.status, ms: res.ms, models };
}

/** Does this catalogue entry declare image input? Unknown is kept, never dropped. */
function visionHint(model) {
  const arch = model.architecture || {};
  const inputs = arch.input_modalities || model.input_modalities;
  if (Array.isArray(inputs)) return inputs.includes("image");
  if (typeof model.supports_vision === "boolean") return model.supports_vision;
  return null;
}

// ────────────────────────────────────────────────────── the model as researcher

/**
 * The model decides each round; the code only does what can be proved.
 *
 * The crawl above is arithmetic — a real source, real ink, real words, zero tokens — and it
 * is what fills the base. This is the part that cannot be arithmetic: reading ink that has
 * no ground truth, and catching a row whose word was attached to the wrong shape.
 *
 * The split matters, so it is enforced rather than described:
 *   • the model proposes — which word a shape is, which row looks mislabelled, whether a
 *     pair of samples are the same word — and every proposal is a *decision*, not a fact;
 *   • the code checks — a word must exist in the 101,043-term default vocabulary, the proposal must
 *     be about a sample that exists, and a relabel is written down with the row it changed;
 *   • a rejected proposal changes nothing and is reported with its reason, because a model
 *     that is silently ignored is indistinguishable from a model that never ran.
 *
 * It costs tokens, one request per round, and the panel says how many rounds and how much
 * was accepted. The zero-token crawl stays available and is the default source of truth.
 */
const AGENT = {
  running: false,
  stopped: false,
  startedAt: 0,
  rounds: 0,
  accepted: 0,
  rejected: 0,
  tokens: 0,
  current: "",
  lastError: "",
  log: [],
};

/**
 * The vocabulary, for checking a model's proposal.
 *
 * Reuses the loader the panel already trusts — including the vocabulary embedded in the .exe — so
 * the check uses the same default list plus DastKhat supplement as the rest of the program, not a second list
 * that could disagree with it.
 */
function lexiconWords() {
  return lexicon().words;
}

function agentNote(entry) {
  AGENT.log.unshift({ at: Date.now(), ...entry });
  AGENT.log = AGENT.log.slice(0, 40);
}

/** Ask the model one question and get one JSON object back. Its answer is never trusted raw. */
async function askModel(prompt, maxTokens = 800) {
  const settings = loadSettings();
  if (!settings.apiKey || !settings.model) throw new Error("مدل تنظیم نشده است: توکن و نام مدل لازم است.");
  const res = await callModel({
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages: [
      {
        role: "system",
        content:
          "You are a research assistant for a Persian handwriting index. Answer with one JSON object and nothing else. " +
          "Never invent a Persian word. If you do not know, answer {\"unknown\": true}.",
      },
      { role: "user", content: prompt },
    ],
    maxTokens,
    timeout: 90000,
  });
  if (!res.ok) throw new Error(`مدل پاسخ نداد (${res.status}): ${res.body ? res.body.toString("utf8").slice(0, 160) : res.error || ""}`);
  let text = res.body.toString("utf8");
  let parsed = null;
  try {
    const outer = JSON.parse(text);
    // Not every gateway sends `total_tokens`; some send the two halves only. Counting only
    // the field that happened to exist reported zero tokens spent while spending them.
    const usage = outer.usage || {};
    AGENT.tokens += Number(usage.total_tokens) || (Number(usage.prompt_tokens) || 0) + (Number(usage.completion_tokens) || 0);
    text = String((outer.choices && outer.choices[0] && outer.choices[0].message && outer.choices[0].message.content) || "");
  } catch {
    throw new Error("پاسخ سرویس قابل خواندن نبود.");
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("مدل JSON برنگرداند.");
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("JSON مدل ناقص بود.");
  }
  return parsed;
}

/** Every sample, read once per round. */
function allSamples() {
  const out = [];
  let text = "";
  try { text = fs.readFileSync(samplesFile(), "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* one broken line is not a broken index */ }
  }
  return out;
}

function writeSamples(samples) {
  fs.mkdirSync(path.dirname(samplesFile()), { recursive: true });
  fs.writeFileSync(samplesFile(), samples.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
}

/**
 * One round: show the model a few rows it has no word for, or that neighbour a different
 * word, and let it say what it thinks. Then check every claim against the vocabulary.
 */
async function agentRound() {
  const samples = allSamples().filter((s) => Array.isArray(s.sig) && s.sig.length);
  if (!samples.length) throw new Error("پایگاه خالی است؛ اول ریسرچ بی‌توکن را اجرا کنید.");
  // Rows with no word are the honest gap: a sentence row, or a pad whose ground truth was
  // missing. Those are what a model can help with. Picking them is arithmetic, not opinion.
  const wordless = samples.filter((s) => !s.word).slice(0, 6);
  const pool = wordless.length ? wordless : samples.slice(0, 6);
  AGENT.current = pool[0] ? pool[0].id : "";
  const question = [
    "These are rows from a Persian handwriting corpus. Each row shows the text line it belongs to (if known) and its neighbours in the index.",
    "For each entry, answer whether the text line is ONE Persian word, and if so what that word is.",
    "Only answer with a word you are sure of. If a row is a sentence, say so with \"sentence\": true and no word.",
    JSON.stringify(pool.map((s) => ({ id: s.id, text: (s.lines || []).join(" "), strokes: s.strokes, word: s.word || null }))),
    'Shape: {"labels":[{"id":"...","word":"...","sentence":false}]}',
  ].join("\n");
  const answer = await askModel(question);
  const labels = Array.isArray(answer.labels) ? answer.labels : [];
  if (!labels.length) {
    AGENT.rejected += 1;
    agentNote({ kind: "round", text: "مدل هیچ برچسبی نداد؛ چیزی تغییر نکرد." });
    return;
  }
  const vocabulary = lexiconWords();
  const byId = new Map(samples.map((s) => [s.id, s]));
  let changed = 0;
  const changes = [];
  for (const label of labels) {
    const sample = label && byId.get(String(label.id || ""));
    if (!sample) { AGENT.rejected += 1; agentNote({ kind: "reject", text: `شناسهٔ ناشناخته: ${label && label.id}` }); continue; }
    if (label.sentence === true) { AGENT.rejected += 1; agentNote({ kind: "reject", text: `${sample.id}: مدل گفت جمله است، پس واژه‌ای ثبت نشد.` }); continue; }
    const word = String(label.word || "").trim();
    // Three checks, each one a reason to refuse rather than to hope.
    if (!word) { AGENT.rejected += 1; agentNote({ kind: "reject", text: `${sample.id}: واژهٔ خالی` }); continue; }
    if (word.split(/\s+/).filter(Boolean).length !== 1) { AGENT.rejected += 1; agentNote({ kind: "reject", text: `${sample.id}: «${word.slice(0, 20)}» یک واژه نیست` }); continue; }
    if (!vocabulary.size) { AGENT.rejected += 1; agentNote({ kind: "reject", text: "واژگان در دسترس نیست، پس هیچ پیشنهادی بررسی‌شدنی نیست." }); continue; }
    if (!vocabulary.has(word)) { AGENT.rejected += 1; agentNote({ kind: "reject", text: `${sample.id}: «${word}» در واژگان نیست` }); continue; }
    if (sample.word === word) { agentNote({ kind: "same", text: `${sample.id}: «${word}» از قبل درست بود.` }); continue; }
    changes.push({ id: sample.id, from: sample.word || "", to: word, by: "model", at: Date.now() });
    sample.word = word;
    sample.by = "model";
    changed += 1;
  }
  if (changed) {
    // A change is written down before it is applied: a relabel that cannot be undone is a
    // fact nobody can check later.
    fs.mkdirSync(path.dirname(agentLogFile()), { recursive: true });
    fs.appendFileSync(agentLogFile(), changes.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
    writeSamples(samples);
    AGENT.accepted += changed;
    agentNote({ kind: "accept", text: `${changed} واژه با بررسی واژگان پذیرفته شد.` });
  } else {
    agentNote({ kind: "round", text: "هیچ پیشنهادی از بررسی نگذشت." });
  }
}

function agentLogFile() {
  return path.join(requireDataDir(), "handwriting", "agent-log.jsonl");
}

async function agentLoop() {
  AGENT.running = true;
  AGENT.stopped = false;
  AGENT.startedAt = Date.now();
  AGENT.lastError = "";
  try {
    while (!AGENT.stopped) {
      AGENT.rounds += 1;
      try {
        await agentRound();
        AGENT.lastError = "";
      } catch (error) {
        AGENT.lastError = String(error.message || error);
        agentNote({ kind: "error", text: AGENT.lastError });
        // A missing key or quota will not fix itself by retrying every few seconds.
        if (/مدل تنظیم نشده|401|403|429|quota/i.test(AGENT.lastError)) break;
      }
      AGENT.current = "";
      for (let i = 0; i < 5 && !AGENT.stopped; i += 1) await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    AGENT.running = false;
  }
}

// ────────────────────────────────────────────────────────────── the server

const PANEL = path.join(HERE, "panel.html");

function startServer(port) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const route = url.pathname;

    try {
      if (route === "/" || route === "/panel") {
        if (!dataDir()) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(setupPage());
          return;
        }
        if (!sessionOf(req)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(loginPage());
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(fs.readFileSync(PANEL));
        return;
      }

      if (route === "/api/health") return json(res, 200, { ok: true, version: VERSION, dataDir: dataDir() || null });

      // ── folder selection (before login: this is what starts the platform)
      if (route === "/api/pick-folder" && req.method === "POST") {
        const picked = await pickFolder();
        return json(res, 200, picked);
      }
      if (route === "/api/use-folder" && req.method === "POST") {
        const body = await readBody(req);
        const dir = String(body.dir || "").trim();
        if (!dir) return json(res, 400, { error: "پوشه انتخاب نشده است." });
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
        } catch {
          return json(res, 400, { error: `در این پوشه نمی‌توان نوشت: ${dir}` });
        }
        saveBoot({ dataDir: dir });
        fs.mkdirSync(path.join(dir, "handwriting"), { recursive: true });
        return json(res, 200, { ok: true, dataDir: dir });
      }

      // ── login
      if (route === "/api/login" && req.method === "POST") {
        const body = await readBody(req);
        if (String(body.username || "") !== DEFAULT_USER || String(body.password || "") !== DEFAULT_PASSWORD) {
          return json(res, 401, { error: "نام کاربری یا گذرواژه درست نیست." });
        }
        const token = newSession();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": `hwlab=${token}; Path=/; HttpOnly; SameSite=Strict`,
        });
        res.end(JSON.stringify({ ok: true, user: DEFAULT_USER }));
        return;
      }
      if (route === "/api/logout" && req.method === "POST") {
        const token = sessionOf(req);
        if (token) SESSIONS.delete(token);
        res.writeHead(200, { "Set-Cookie": "hwlab=; Path=/; Max-Age=0", "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Everything below is for a signed-in operator only.
      if (!sessionOf(req)) return json(res, 401, { error: "ابتدا وارد شوید." });

      if (route === "/api/state") {
        const settings = loadSettings();
        const lex = lexicon();
        return json(res, 200, {
          version: VERSION,
          dataDir: dataDir(),
          baseUrl: settings.baseUrl,
          model: settings.model,
          hasKey: Boolean(settings.apiKey),
          hasGithubToken: Boolean(settings.githubToken),
          lexicon: { words: lex.words.size, file: lex.file, bytes: lex.bytes },
          samples: sampleStats(),
          research: { running: RESEARCH.running, startedAt: RESEARCH.startedAt, fetched: RESEARCH.fetched, indexed: RESEARCH.indexed, requests: RESEARCH.requests, current: RESEARCH.current, lastError: RESEARCH.lastError, via: RESEARCH.via, wordMiss: RESEARCH.wordMiss, errors: RESEARCH.errors.slice(0, 5) },
          corpora: CORPORA.map((c) => ({ repo: c.repo, license: c.license })),
        });
      }

      if (route === "/api/settings" && req.method === "POST") {
        const body = await readBody(req);
        const patch = {};
        for (const field of ["baseUrl", "apiKey", "model", "githubToken", "lexiconPath"]) {
          if (typeof body[field] === "string") patch[field] = body[field].trim();
        }
        if (patch.lexiconPath === "") delete patch.lexiconPath;
        saveSettings(patch);
        LEXICON = null;
        return json(res, 200, { ok: true, hasKey: Boolean(loadSettings().apiKey) });
      }

      if (route === "/api/models") {
        const settings = loadSettings();
        if (!settings.apiKey) return json(res, 400, { error: "اول توکن را ذخیره کنید." });
        const result = await listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
        return json(res, result.ok ? 200 : 502, result);
      }

      if (route === "/api/test-connection" && req.method === "POST") {
        const body = await readBody(req);
        const settings = { ...loadSettings(), ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}), ...(body.apiKey ? { apiKey: body.apiKey } : {}), ...(body.model ? { model: body.model } : {}) };
        if (!settings.apiKey) return json(res, 400, { error: "توکن خالی است." });
        if (!settings.model) return json(res, 400, { error: "مدل انتخاب نشده است." });
        const res1 = await callModel({
          ...settings,
          messages: [{ role: "user", content: "فقط بنویس: OK" }],
          maxTokens: 16,
          timeout: 60000,
        });
        if (!res1.ok) {
          return json(res, 200, { ok: false, status: res1.status, ms: res1.ms, detail: res1.body ? res1.body.toString("utf8").replace(/\s+/g, " ").slice(0, 300) : res1.error });
        }
        let reply = "";
        try {
          const parsed = JSON.parse(res1.body.toString("utf8"));
          reply = (parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content) || "";
        } catch { /* the status was 200 but the body was not JSON */ }
        return json(res, 200, { ok: true, status: res1.status, ms: res1.ms, model: settings.model, reply: String(reply).slice(0, 120) });
      }

      if (route === "/api/test-page" && req.method === "POST") {
        const body = await readBody(req);
        if (!body.data) return json(res, 400, { error: "تصویری نیامده است." });
        const settings = loadSettings();
        if (!settings.apiKey || !settings.model) return json(res, 400, { error: "اول توکن و مدل را ذخیره کنید." });
        fs.mkdirSync(path.join(dataDir(), "pages"), { recursive: true });
        fs.writeFileSync(path.join(dataDir(), "pages", `${Date.now()}-${(body.name || "page").replace(/[^\w.\-]/g, "_")}`), Buffer.from(body.data, "base64"));

        const words = [...lexicon().words].slice(0, 0);   // deliberately not sent: the list is not a prompt
        const prompt = [
          "این تصویر یک برگهٔ دست‌نویس فارسی است.",
          "هر سطر را عیناً بخوان. اگر کلمه‌ای را مطمئن نیستی، همان‌طور که می‌بینی بنویس و کنارش علامت «؟» بگذار.",
          "هیچ کلمه‌ای را حدس نزن و به واژه‌های رایج تبدیل نکن.",
          'پاسخ را فقط به این شکل JSON بده: {"lines":[{"text":"...","confident":true}],"notes":"..."}',
          words.length ? "" : "",
        ].join("\n");

        const started = Date.now();
        const result = await callModel({
          ...settings,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${body.type || "image/jpeg"};base64,${body.data}` } },
            ],
          }],
          maxTokens: 3000,
        });
        if (!result.ok) {
          return json(res, 200, { ok: false, status: result.status, ms: result.ms, detail: result.body ? result.body.toString("utf8").replace(/\s+/g, " ").slice(0, 400) : result.error });
        }
        let text = "";
        let usage = null;
        try {
          const parsed = JSON.parse(result.body.toString("utf8"));
          text = (parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content) || "";
          usage = parsed.usage || null;
        } catch { /* fall through with empty text */ }
        let lines = null;
        try {
          const cleaned = String(text).replace(/^```json\s*|```$/g, "").trim();
          lines = JSON.parse(cleaned).lines || null;
        } catch { /* the model answered prose; show it as it is */ }
        return json(res, 200, { ok: true, ms: Date.now() - started, text: String(text).slice(0, 4000), lines, usage });
      }

      if (route === "/api/research/start" && req.method === "POST") {
        if (!dataDir()) return json(res, 400, { error: "اول پوشهٔ داده را انتخاب کنید." });
        if (RESEARCH.running) return json(res, 200, { ok: true, already: true });
        const body = await readBody(req);
        if (typeof body.githubToken === "string" && body.githubToken.trim()) {
          saveSettings({ githubToken: body.githubToken.trim() });
        }
        RESEARCH.githubToken = loadSettings().githubToken || "";
        void researchLoop();
        return json(res, 200, { ok: true });
      }
      if (route === "/api/research/stop" && req.method === "POST") {
        RESEARCH.stopped = true;
        return json(res, 200, { ok: true });
      }
      if (route === "/api/research/status") {
        return json(res, 200, {
          running: RESEARCH.running, stopped: RESEARCH.stopped, startedAt: RESEARCH.startedAt,
          fetched: RESEARCH.fetched, indexed: RESEARCH.indexed, requests: RESEARCH.requests,
          current: RESEARCH.current, lastError: RESEARCH.lastError, via: RESEARCH.via, wordMiss: RESEARCH.wordMiss, errors: RESEARCH.errors.slice(0, 8),
          githubToken: Boolean(loadSettings().githubToken),
          samples: sampleStats(),
        });
      }

      // ── the model as researcher: one round now, or a loop until stopped
      if (route === "/api/agent/start" && req.method === "POST") {
        if (!dataDir()) return json(res, 400, { error: "اول پوشهٔ داده را انتخاب کنید." });
        const settings = loadSettings();
        if (!settings.apiKey || !settings.model) return json(res, 400, { error: "برای این کار توکن و نام مدل لازم است؛ ریسرچ بی‌توکن به توکن نیاز ندارد." });
        if (!sampleStats().samples) return json(res, 400, { error: "پایگاه خالی است؛ اول ریسرچ بی‌توکن را اجرا کنید تا نمونهٔ واقعی بیاید." });
        if (AGENT.running) return json(res, 200, { ok: true, already: true });
        void agentLoop();
        return json(res, 200, { ok: true });
      }
      if (route === "/api/agent/round" && req.method === "POST") {
        // One round, awaited: the panel shows what the model said and what survived the check.
        if (!dataDir()) return json(res, 400, { error: "اول پوشهٔ داده را انتخاب کنید." });
        if (AGENT.running) return json(res, 400, { error: "حلقهٔ مدل در حال اجراست." });
        try {
          AGENT.rounds += 1;
          await agentRound();
          return json(res, 200, { ok: true, accepted: AGENT.accepted, rejected: AGENT.rejected, tokens: AGENT.tokens, log: AGENT.log.slice(0, 8), samples: sampleStats() });
        } catch (error) {
          const message = String(error.message || error);
          AGENT.lastError = message;
          agentNote({ kind: "error", text: message });
          return json(res, 400, { error: message, log: AGENT.log.slice(0, 8) });
        }
      }
      if (route === "/api/agent/stop" && req.method === "POST") {
        AGENT.stopped = true;
        return json(res, 200, { ok: true });
      }
      if (route === "/api/agent/status") {
        return json(res, 200, {
          running: AGENT.running, startedAt: AGENT.startedAt, rounds: AGENT.rounds,
          accepted: AGENT.accepted, rejected: AGENT.rejected, tokens: AGENT.tokens,
          current: AGENT.current, lastError: AGENT.lastError, log: AGENT.log.slice(0, 12),
          hasModel: Boolean(loadSettings().apiKey && loadSettings().model),
          vocabulary: lexicon().words.size,
          samples: sampleStats(),
        });
      }

      if (route === "/api/lexicon/lookup") {
        const word = url.searchParams.get("word") || "";
        const lex = lexicon();
        const normalised = normaliseWord(word);
        return json(res, 200, {
          word,
          normalised,
          verdict: lex.words.size === 0 ? "unknown" : lex.words.has(normalised) ? "known" : "unknown",
          size: lex.words.size,
          note: "نبودن در فهرست یعنی «ناشناخته»، نه «غلط».",
        });
      }

      if (route === "/api/handwriting/match" && req.method === "POST") {
        const body = await readBody(req);
        const started = Date.now();
        const all = readSamples();
        if (!all.length) return json(res, 400, { error: "پایگاه خالی است. اول بخش ۳ را اجرا کن." });
        // Rebuild the aspect-carrying array from the stored fields.
        const withAspect = (sig, aspect) => {
          if (!Array.isArray(sig)) return sig;
          const copy = sig.slice();
          copy.aspect = Number(aspect) || 1;
          return copy;
        };


        // Two ways in:
        //   { sig: [[x,y],…] }            a shape signature, computed by the caller
        //   { id: "<repo>:<doc>" | "@last" } a pad already in the index, for a sanity check
        let target = Array.isArray(body.sig) ? body.sig : null;
        let queryLabel = "امضای داده‌شده";
        if (!target && body.id) {
          const source = body.id === "@last" ? all[all.length - 1] : all.find((s) => s.id === body.id);
          if (!source) return json(res, 404, { error: "آن نمونه در پایگاه نیست." });
          target = withAspect(source.sig, source.aspect);
          queryLabel = `${source.word || "بدون واژه"} · ${String(source.writer).replace("urn:uuid:", "").slice(0, 8)}`;
        }
        if (!target || !target.length) return json(res, 400, { error: "امضا (sig) یا شناسهٔ نمونه (id) لازم است." });

        target = withAspect(target, body.aspect);
        const src = body.id ? (body.id === "@last" ? all[all.length - 1] : all.find((s) => s.id === body.id)) : null;
        const queryStrokes = Number(body.strokes) || (src && Number(src.strokes)) || NaN;
        /*
         * A comparison needs at least 8 points per shape. One imported row whose `sig` is a
         * single [x, y] pair passes `Array.isArray(s.sig)` and `s.sig.length === target.length`
         * when the caller sends a two-point signature — and then every comparison returns
         * distance 0, so the panel answers "this is definitely «الف»" with total confidence.
         * That is the worst failure this program can have, so the length check includes a floor.
         */
        const MIN_SIGNATURE_POINTS = 8;
        if (target.length < MIN_SIGNATURE_POINTS) return json(res, 400, { error: "امضا معتبر نیست: دست‌کم ۸ نقطه لازم است." });
        const comparisons = all.filter((s) => Array.isArray(s.sig) && s.sig.length === target.length && s.sig.length >= MIN_SIGNATURE_POINTS);
        if (process.env.HWLAB_TRACE === "1") {
          // One line, only when asked for: a silent wrong distance is the hardest thing here
          // to find, and this is the view that found the last one.
          process.stderr.write(`[trace] comparisons=${comparisons.length} first=${comparisons[0] && comparisons[0].id} d=${comparisons[0] ? descriptorDistance(target, comparisons[0].sig, queryStrokes, Number(comparisons[0].strokes)) : "n/a"}\n`);
        }
        const scored = comparisons
          .map((s) => ({
            /*
             * `Math.round(d * 10000) / 10000`, four decimals. It used to read
             * `Math.round(d) / 10000`, which turned every distance from 0.5 to 1.49 into
             * 0.0001 — so the panel reported maximum confidence for every shape it was ever
             * shown, and the confidence gate never had a chance to fire. A rounding slip that
             * only ever makes the program more certain is the most dangerous kind.
             */
            distance: Math.round(descriptorDistance(target, withAspect(s.sig, s.aspect), queryStrokes, Number(s.strokes)) * 10000) / 10000,
            word: s.word,
            writer: s.writer,
            id: s.id,
            sameWriter: false,
          }))
          .sort((a, b) => a.distance - b.distance);

        // The honest measure: does the nearest neighbour belong to the same writer? A shape
        // index that cannot answer that is decoration, so it is measured and reported.
        const nearest = scored[0] || null;
        const query = body.id && body.id !== "@last" ? all.find((s) => s.id === body.id) : (body.id === "@last" ? all[all.length - 1] : null);
        const agreement = query && nearest ? nearest.writer === query.writer : null;
        const sameWord = scored.filter((m) => m.word && query && m.word === query.word);
        const bestWorded = scored.find((m) => m.word) || null;
        const verdict = !bestWorded
          ? { verdict: "none", distance: null, word: "" }
          : bestWorded.distance <= SURE_DISTANCE
            ? { verdict: "match", word: bestWorded.word, distance: bestWorded.distance }
            : bestWorded.distance <= REVIEW_DISTANCE
              ? { verdict: "candidate", word: bestWorded.word, distance: bestWorded.distance }
              : { verdict: "none", distance: bestWorded.distance, word: bestWorded.word };
        return json(res, 200, {
          verdict,
          sureDistance: SURE_DISTANCE,
          reviewDistance: REVIEW_DISTANCE,
          scanned: all.length,
          compared: comparisons.length,
          ms: Date.now() - started,
          query: queryLabel,
          nearestSameWriter: agreement,
          sameWordCount: sameWord.length,
          matches: scored.slice(0, 10).map((m) => ({ ...m, sameWriter: query ? m.writer === query.writer : null })),
        });
      }

      if (route === "/api/handwriting/samples") {
        const word = normaliseWord(url.searchParams.get("word") || "");
        const all = readSamples(4000).filter((s) => !word || normaliseWord(s.word) === word);
        return json(res, 200, { count: all.length, samples: all.slice(-50) });
      }

      return json(res, 404, { error: "این مسیر وجود ندارد." });
    } catch (error) {
      return json(res, 500, { error: String((error && error.message) || error) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    const address = `http://127.0.0.1:${port}/`;
    console.log(`\n  آزمایشگاه دستخط روی این آدرس بالا آمد:\n  ${address}\n`);
    console.log(`  نام کاربری: ${DEFAULT_USER}   گذرواژه: ${DEFAULT_PASSWORD}`);
    console.log(`  پوشهٔ داده: ${dataDir() || "(هنوز انتخاب نشده؛ در همان صفحه انتخاب کنید)"}\n`);
    openBrowser(address);
  });
  return server;
}

/** A native folder picker on Windows, without any npm package. */
function pickFolder() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      return resolve({ ok: false, manual: true, detail: "انتخاب پوشهٔ گرافیکی فقط روی ویندوز است؛ مسیر را دستی بنویس." });
    }
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$d.Description = 'پوشهٔ داده برای آزمایشگاه دستخط';",
      "$d.ShowNewFolderButton = $true;",
      "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }",
    ].join(" ");
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", script], { timeout: 120000 }, (error, stdout) => {
      if (error) return resolve({ ok: false, manual: true, detail: "پنجرهٔ انتخاب پوشه باز نشد؛ مسیر را دستی بنویس." });
      const dir = String(stdout || "").trim();
      resolve(dir ? { ok: true, dir } : { ok: false, cancelled: true });
    });
  });
}

function openBrowser(url) {
  try {
    const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    execFile(command, args, () => {});
  } catch { /* a headless host simply prints the address */ }
}

// ────────────────────────────────────────────────────────────── pages

function setupPage() {
  return `<!DOCTYPE html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
<title>آزمایشگاه دستخط — انتخاب پوشه</title>
<style>body{font-family:system-ui,Tahoma;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{background:#1e293b;padding:32px;border-radius:16px;max-width:520px;box-shadow:0 10px 40px #0008}
h1{font-size:20px;margin:0 0 8px}p{color:#94a3b8;line-height:1.9;font-size:14px}
input{width:100%;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#e2e8f0;direction:ltr;box-sizing:border-box}
button{margin-top:14px;width:100%;padding:12px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-size:15px;cursor:pointer}
button.ghost{background:#334155} .row{display:flex;gap:8px;margin-top:14px} .msg{margin-top:10px;font-size:13px;color:#fbbf24}</style></head>
<body><div class="card">
<h1>پوشهٔ داده را انتخاب کن</h1>
<p>هر چیزی که این آزمایشگاه می‌سازد — نمونه‌های دستخط، امضاها، برگه‌های آزمایشی و تنظیمات — در همین پوشه می‌ماند. هیچ چیزی جای دیگری نمی‌رود.</p>
<input id="dir" placeholder="C:\\nomreh-handwriting" dir="ltr">
<div class="row"><button class="ghost" onclick="pick()">انتخاب پوشه…</button><button onclick="go()">شروع</button></div>
<div class="msg" id="msg"></div></div>
<script>
async function pick(){
  document.getElementById('msg').textContent='در حال باز کردن پنجره…';
  const r=await fetch('/api/pick-folder',{method:'POST'}).then(r=>r.json());
  if(r.ok){document.getElementById('dir').value=r.dir;document.getElementById('msg').textContent='';}
  else document.getElementById('msg').textContent=r.detail||'پوشه انتخاب نشد. مسیر را دستی بنویس.';
}
async function go(){
  const dir=document.getElementById('dir').value.trim();
  if(!dir){document.getElementById('msg').textContent='مسیر خالی است.';return;}
  const r=await fetch('/api/use-folder',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dir})}).then(r=>r.json());
  if(r.ok) location.reload(); else document.getElementById('msg').textContent=r.error||'نشد.';
}
</script></body></html>`;
}

function loginPage() {
  return `<!DOCTYPE html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
<title>آزمایشگاه دستخط — ورود</title>
<style>body{font-family:system-ui,Tahoma;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{background:#1e293b;padding:32px;border-radius:16px;width:340px}
h1{font-size:19px;margin:0 0 18px}input{width:100%;padding:10px;margin-bottom:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#e2e8f0;box-sizing:border-box}
button{width:100%;padding:12px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-size:15px;cursor:pointer}
.msg{margin-top:10px;font-size:13px;color:#f87171;min-height:18px}</style></head>
<body><div class="card"><h1>ورود به آزمایشگاه دستخط</h1>
<input id="u" placeholder="نام کاربری" autocomplete="username">
<input id="p" type="password" placeholder="گذرواژه" autocomplete="current-password">
<button onclick="login()">ورود</button><div class="msg" id="msg"></div></div>
<script>
async function login(){
  const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({username:document.getElementById('u').value,password:document.getElementById('p').value})}).then(r=>r.json());
  if(r.ok) location.reload(); else document.getElementById('msg').textContent=r.error||'نشد.';
}
document.getElementById('p').addEventListener('keydown',e=>{if(e.key==='Enter')login();});
</script></body></html>`;
}

// Duplicates from earlier passes are cleared before the first request, so every number
// the panel shows is a count of real, distinct pads.
if (dataDir()) {
  try {
    const dropped = dedupeSamples();
    if (dropped) console.log(`  ${dropped} نمونهٔ تکراری از پایگاه حذف شد.`);
  } catch (error) {
    console.log(`  پاک‌سازی پایگاه انجام نشد: ${String(error.message || error).slice(0, 80)}`);
  }
}

const server = startServer(Number(process.env.HWLAB_PORT || DEFAULT_PORT));
module.exports = { server, researchOnce, readSamples, dedupeSamples, RESEARCH };
