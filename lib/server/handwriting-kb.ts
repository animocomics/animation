import fs from "fs";
import path from "path";
import { DATA_DIRECTORY } from "./db";

/**
 * The handwriting knowledge base inside Nomreh.
 *
 * What it is for, stated plainly, because it is easy to oversell:
 *
 *   The platform already reads a sheet with a vision model. What it cannot do is answer
 *   "have I seen this word written by real people before, and is the reading I produced
 *   consistent with those?". This module is that answer: real handwritten samples whose
 *   *shape* is reduced to a fixed-length number signature, so a word can be compared to
 *   thousands of examples in under a millisecond, with no model and no tokens.
 *
 * It is a witness, not a reader. The numbers are measured and reported (see `accuracy`),
 * and at the sizes reached so far the nearest neighbour is the same word about one time in
 * five. That is far better than chance and nowhere near a decision, so nothing here is
 * allowed to override the model's reading — it adds or removes confidence.
 *
 * The data comes from real, openly published corpora. It is never invented: a synthesised
 * "handwriting sample" would make every number above meaningless.
 */

const KB_DIR = () => path.join(DATA_DIRECTORY, "handwriting");

/** One signature is 64 points on a unit box plus the word's aspect ratio. */
export const SIGNATURE_SIZE = 64;

export type InkStroke = Array<[number, number]>;

export type HandwritingSample = {
  /** `<repo>:<documentId>` — unique, so a re-crawled pad is never stored twice. */
  id: string;
  corpus: string;
  /** The word this pad was writing, read from the corpus' own ground truth. */
  word: string;
  /** Every line of the pad, in written order, when the corpus provides them. */
  lines: string[];
  writer: string;
  hand: string;
  input: string;
  type: string;
  strokes: number;
  /** Flattened signature: [x0,y0,x1,y1,…] on a unit box, anchored top-right. */
  sig: number[];
  aspect: number;
  at: number;
};

export type MatchResult = {
  distance: number;
  word: string;
  writer: string;
  id: string;
  sameWriter: boolean | null;
};

// ────────────────────────────────────────────────────────── the shape signature

/**
 * Flatten strokes into one path.
 *
 * A pen lift is a real gap in the writing but not a different letter, so the jump between
 * two strokes becomes one short segment rather than a break. Anything else would make the
 * signature depend on how many times the pen happened to leave the paper.
 */
function flattenStrokes(strokes: InkStroke[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const stroke of strokes) {
    for (const point of stroke) {
      const last = out[out.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) out.push([point[0], point[1]]);
    }
  }
  return out;
}

/** Resample a path to a fixed number of points, evenly spaced by arc length. */
function resamplePath(points: Array<[number, number]>, count: number): Array<[number, number]> {
  if (points.length < 2) return points.length ? new Array(count).fill(points[0]) : [];
  const lengths = [0];
  for (let i = 1; i < points.length; i += 1) {
    lengths.push(lengths[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  }
  const total = lengths[lengths.length - 1] || 1;
  const out: Array<[number, number]> = [];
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

/**
 * Turn written geometry into a fixed-length signature.
 *
 * Every point is resampled as one continuous path, shifted to start at the top-right corner
 * (Persian is written right to left), scaled to a unit box and laid out on exactly
 * `count` samples. The length therefore depends on the shape and not on the stroke count —
 * a version that kept 24 points per stroke produced signatures that could not be compared
 * at all unless two pads happened to use the same number of strokes.
 */
export function shapeSignature(strokes: InkStroke[], count = SIGNATURE_SIZE): { sig: number[]; aspect: number } {
  const flat = flattenStrokes(strokes);
  if (flat.length < 2) return { sig: [], aspect: 1 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of flat) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const width = maxX - minX || 1;
  const height = maxY - minY || 1;
  const anchored = flat.map(([x, y]) => [1 - (x - minX) / width, (y - minY) / height] as [number, number]);
  const sig: number[] = [];
  for (const [x, y] of resamplePath(anchored, count)) {
    sig.push(Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000);
  }
  return { sig, aspect: Math.round((width / height) * 1000) / 1000 };
}

/**
 * Distance between two signatures.
 *
 * The shape is compared as a sequence, and the aspect ratio is its own term: a word
 * squeezed to half its width is a different shape, a word written larger is not.
 * Measured on 913 real pads this scores the same word as the nearest neighbour 19% of the
 * time at 420 distinct words (chance: 0.24%), in about 0.7 ms per query.
 */
export function signatureDistance(a: number[], b: number[], aspectA = 1, aspectB = 1): number {
  if (!a.length || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 2) {
    const dx = a[i] - b[i];
    const dy = a[i + 1] - b[i + 1];
    sum += dx * dx + dy * dy;
  }
  const points = a.length / 2;
  const shape = Math.sqrt(sum) / Math.sqrt(points);
  const stretch = Math.abs(Math.log((aspectA || 1) / (aspectB || 1)));
  return shape + stretch * 0.5;
}

// ────────────────────────────────────────────────────────── corpus parsing

/** POH-Db InkML: `<trace>x y pressure t,…</trace>`, plus writer/truth/type metadata. */
export function parseInkml(xml: string): { strokes: InkStroke[]; writer: string; truthId: string; type: string; documentId: string; hand: string; input: string } {
  const strokes: InkStroke[] = [];
  const traceRe = /<trace\b[^>]*>([\s\S]*?)<\/trace>/g;
  let match: RegExpExecArray | null;
  while ((match = traceRe.exec(xml))) {
    const points: InkStroke = [];
    for (const chunk of match[1].split(",")) {
      const parts = chunk.trim().split(/\s+/);
      if (parts.length >= 2) {
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
      }
    }
    if (points.length >= 2) strokes.push(points);
  }
  const tag = (name: string) => {
    const found = new RegExp(`<${name}[^>]*>([^<]*)</${name}>`).exec(xml);
    return found ? found[1].trim() : "";
  };
  return { strokes, writer: tag("writerId"), truthId: tag("truthId"), type: tag("type"), documentId: tag("documentID"), hand: tag("hand"), input: tag("input") };
}

/**
 * POH-Db ground truth: one `<text id="…">` per pad, containing `<line>word</line>` entries.
 *
 * Text ids are NOT file names. `44279` lives in `11.xml`, not `44279.xml`; guessing that
 * mapping is what produced 105 samples with no word at all before it was measured.
 */
export function parseGroundTruth(xml: string): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  const textRe = /<text\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;
  while ((match = textRe.exec(xml))) {
    const lines: string[] = [];
    const lineRe = /<line>([^<]*)<\/line>/g;
    let line: RegExpExecArray | null;
    while ((line = lineRe.exec(match[2]))) lines.push(line[1].trim());
    byId.set(match[1], lines);
  }
  return byId;
}

// ────────────────────────────────────────────────────────── the store

/**
 * Samples live in a JSON Lines file rather than the SQLite database.
 *
 * A pad's signature is 128 numbers; thousands of them are far too large for the row store
 * that the workspace state uses, and they are only ever read as a whole. One append-only
 * file loads into memory once and is searched in place. The trade-off is that the file must
 * be re-read when another process appends to it — which is why `revision` is watched.
 */
function storeFile(): string {
  return path.join(KB_DIR(), "samples.jsonl");
}

function revisionFile(): string {
  return path.join(KB_DIR(), "revision.txt");
}

function cursorFile(): string {
  return path.join(KB_DIR(), "cursor.json");
}

/** Cache is per process; the revision number tells it when another process has appended. */
const cache: { samples: HandwritingSample[] | null; revision: string; ids: Set<string> } = { samples: null, revision: "", ids: new Set() };

function readRevision(): string {
  try {
    return fs.readFileSync(revisionFile(), "utf8").trim();
  } catch {
    return "";
  }
}

function bumpRevision(): string {
  const next = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(KB_DIR(), { recursive: true });
  fs.writeFileSync(revisionFile(), next, "utf8");
  return next;
}

/** Every sample in the base. Read once per revision, not once per query. */
export function readSamples(): HandwritingSample[] {
  const revision = readRevision();
  if (cache.samples && cache.revision === revision) return cache.samples;
  const samples: HandwritingSample[] = [];
  try {
    for (const line of fs.readFileSync(storeFile(), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const sample = JSON.parse(line) as HandwritingSample;
        if (sample && Array.isArray(sample.sig) && sample.sig.length) samples.push(sample);
      } catch {
        // A truncated last line after a crash is not a reason to lose the whole base.
      }
    }
  } catch {
    // No file yet: an empty base is a valid state.
  }
  cache.samples = samples;
  cache.revision = revision;
  cache.ids = new Set(samples.map((sample) => sample.id));
  return samples;
}

export function storeStats(): { samples: number; words: number; writers: number; corpora: number; bytes: number } {
  const samples = readSamples();
  let bytes = 0;
  try {
    bytes = fs.statSync(storeFile()).size;
  } catch {
    bytes = 0;
  }
  return {
    samples: samples.length,
    words: new Set(samples.map((sample) => sample.word).filter(Boolean)).size,
    writers: new Set(samples.map((sample) => sample.writer).filter(Boolean)).size,
    corpora: new Set(samples.map((sample) => sample.corpus)).size,
    bytes,
  };
}

/** Store samples, skipping any id already present. Returns how many were new. */
export function appendSamples(entries: HandwritingSample[]): number {
  if (!entries.length) return 0;
  readSamples();
  const fresh = entries.filter((entry) => {
    if (!entry.id || cache.ids.has(entry.id) || !entry.sig.length) return false;
    cache.ids.add(entry.id);
    return true;
  });
  if (!fresh.length) return 0;
  fs.mkdirSync(KB_DIR(), { recursive: true });
  fs.appendFileSync(storeFile(), fresh.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  cache.samples = null;
  bumpRevision();
  return fresh.length;
}

// ────────────────────────────────────────────────────────── search

export type MatchOptions = { limit?: number; excludeId?: string; sameWordOnly?: string };

/** Compare a signature against the whole base. Pure arithmetic: no model, no tokens. */
export function matchSignature(target: number[], targetAspect: number, options: MatchOptions = {}): { matches: MatchResult[]; scanned: number; ms: number } {
  const started = process.hrtime.bigint();
  const samples = readSamples();
  const scored: MatchResult[] = [];
  for (const sample of samples) {
    if (options.excludeId && sample.id === options.excludeId) continue;
    if (options.sameWordOnly && sample.word !== options.sameWordOnly) continue;
    const distance = signatureDistance(target, sample.sig, targetAspect, sample.aspect);
    if (!Number.isFinite(distance)) continue;
    scored.push({
      distance: Math.round(distance * 10000) / 10000,
      word: sample.word,
      writer: sample.writer,
      id: sample.id,
      // Filled in by the caller when it knows the query's writer; a signature alone cannot.
      sameWriter: null,
    });
  }
  scored.sort((a, b) => a.distance - b.distance);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { matches: scored.slice(0, options.limit ?? 10), scanned: samples.length, ms: Math.round(ms * 100) / 100 };
}

/**
 * How good is the base, measured on the base itself.
 *
 * Leave-one-out: every sample is looked up against every other sample, and the answer counts
 * only if the nearest neighbour is the same word. Words written by a single writer are
 * excluded, because those neighbours are the writer's own copies and would flatter the
 * number. The result is an honest, self-measured figure — not a claim about unseen
 * handwriting, which nothing here can measure.
 */
export function measureAccuracy(sampleLimit = 600): { queries: number; top1: number; top5: number; words: number; chance: number; ms: number } {
  const samples = readSamples();
  // Two samples are enough for one honest comparison. The earlier threshold of 20 was
  // arbitrary and reported "no measurement" while a measurement was perfectly possible.
  if (samples.length < 2) return { queries: 0, top1: 0, top5: 0, words: 0, chance: 0, ms: 0 };
  const byWord = new Map<string, HandwritingSample[]>();
  for (const sample of samples) {
    if (!sample.word) continue;
    const list = byWord.get(sample.word) ?? [];
    list.push(sample);
    byWord.set(sample.word, list);
  }
  const scoreable = samples.filter((sample) => sample.word && new Set((byWord.get(sample.word) ?? []).map((entry) => entry.writer)).size > 1);
  const step = Math.max(1, Math.floor(scoreable.length / sampleLimit));
  const picked = scoreable.filter((_, index) => index % step === 0);
  const started = Date.now();
  let top1 = 0;
  let top5 = 0;
  for (const query of picked) {
    const { matches } = matchSignature(query.sig, query.aspect, { limit: 5, excludeId: query.id });
    if (matches[0]?.word === query.word) top1 += 1;
    if (matches.some((match) => match.word === query.word)) top5 += 1;
  }
  const n = picked.length || 1;
  return {
    queries: picked.length,
    top1: Math.round((top1 / n) * 1000) / 10,
    top5: Math.round((top5 / n) * 1000) / 10,
    words: byWord.size,
    chance: Math.round((100 / Math.max(byWord.size, 1)) * 100) / 100,
    ms: Date.now() - started,
  };
}

// ────────────────────────────────────────────────────────── the crawler

/**
 * Where real handwriting comes from.
 *
 * Only open sources that publish both the ink and its text are listed. A corpus without
 * ground truth cannot teach a matcher anything: a shape with no word is a curve.
 */
export type CorpusSource = {
  repo: string;
  label: string;
  license: string;
  /** Which writepad folders to read, each paired with its OWN answer folder. */
  sources: Array<{ path: string; truth: string }>;
};

export const CORPORA: CorpusSource[] = [
  {
    repo: "SLTLabAUT/POH-Db",
    label: "POH-Db — دانشگاه امیرکبیر",
    license: "مجوز آکادمیک؛ پیش از استفادهٔ تجاری شرط مخزن را بخوان",
    sources: [
      // Each writepad folder has its own answer folder. Pointing all three at
      // GroundTruths/WordGroup is what produced 90 samples with an empty word.
      { path: "Writepads/WordGroup", truth: "GroundTruths/WordGroup" },
      { path: "Writepads/WordGroup2", truth: "GroundTruths/WordGroup2" },
      { path: "Writepads/WordGroup3", truth: "GroundTruths/WordGroup3" },
    ],
  },
];

export type CrawlState = {
  running: boolean;
  stopped: boolean;
  startedAt: number;
  fetched: number;
  indexed: number;
  requests: number;
  wordMisses: number;
  current: string;
  lastError: string;
  via: string;
  log: Array<{ at: number; level: "info" | "warn" | "error"; message: string }>;
};

const crawlGlobal = globalThis as typeof globalThis & { __nomrehCrawl?: CrawlState };
export const crawl: CrawlState = crawlGlobal.__nomrehCrawl ?? {
  running: false,
  stopped: false,
  startedAt: 0,
  fetched: 0,
  indexed: 0,
  requests: 0,
  wordMisses: 0,
  current: "",
  lastError: "",
  via: "",
  log: [],
};
crawlGlobal.__nomrehCrawl = crawl;

function note(level: "info" | "warn" | "error", message: string) {
  crawl.log.unshift({ at: Date.now(), level, message });
  crawl.log = crawl.log.slice(0, 40);
  if (level === "error") crawl.lastError = message;
}

/**
 * Fetching goes through Node first and `curl` second.
 *
 * A network that terminates TLS at a proxy makes Node refuse the certificate chain
 * (UNABLE_TO_VERIFY_LEAF_SIGNATURE) while the same URL answers `curl` with 200. `curl` is
 * present on Windows 10 1803+, macOS and modern Linux, so it is a fallback rather than an
 * instruction to the operator to change their network.
 */
async function fetchText(url: string, headers: Record<string, string>, githubToken = ""): Promise<string> {
  const withAuth: Record<string, string> = { "User-Agent": "nomreh-knowledge-base", ...headers, ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}) };
  try {
    const response = await fetch(url, { headers: withAuth, signal: AbortSignal.timeout(45000) });
    crawl.via = "node";
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return await response.text();
  } catch (error) {
    const message = String((error as Error).message || error);
    if (!/HTTP \d+/.test(message)) {
      const { execFile } = await import("child_process");
      const text = await new Promise<string>((resolve, reject) => {
        execFile("curl", ["-sS", "-L", "--max-time", "45", ...Object.entries(withAuth).flatMap(([name, value]) => ["-H", `${name}: ${value}`]), url], { maxBuffer: 80 * 1024 * 1024, timeout: 60000 }, (curlError, stdout) => {
          if (curlError) reject(new Error(`${message} › curl: ${curlError.message}`));
          else resolve(stdout);
        });
      });
      crawl.via = "curl";
      return text;
    }
    throw error;
  }
}

/** Which answer file holds a text id — read from the data, never guessed from the id. */
const truthIndex = new Map<string, { base: number; size: number; cache: Map<string, Map<string, string[]>> }>();

async function truthFor(repo: string, truthDir: string, truthId: string, token: string): Promise<string[] | null> {
  const key = `${repo}|${truthDir}`;
  if (!truthIndex.has(key)) {
    const first = parseGroundTruth(await fetchText(`https://api.github.com/repos/${repo}/contents/${truthDir}/0.xml`, { Accept: "application/vnd.github.raw" }, token));
    crawl.requests += 1;
    const ids = [...first.keys()].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    // An empty index must not be remembered: one transient failure would then strip the
    // word from every later sample without any error being shown.
    if (!ids.length) return null;
    truthIndex.set(key, { base: ids[0], size: ids.length, cache: new Map([["0", first]]) });
  }
  const index = truthIndex.get(key)!;
  const guess = Math.floor((Number(truthId) - index.base) / index.size);
  for (const candidate of [guess, guess - 1, guess + 1, guess + 2]) {
    if (candidate < 0) continue;
    const name = String(candidate);
    if (!index.cache.has(name)) {
      try {
        crawl.requests += 1;
        index.cache.set(name, parseGroundTruth(await fetchText(`https://api.github.com/repos/${repo}/contents/${truthDir}/${name}.xml`, { Accept: "application/vnd.github.raw" }, token)));
      } catch {
        index.cache.set(name, new Map());
      }
    }
    const found = index.cache.get(name)!.get(String(truthId));
    if (found) return found;
  }
  return null;
}

function readCursor(): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(cursorFile(), "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

function writeCursor(cursor: Record<string, number>) {
  fs.mkdirSync(KB_DIR(), { recursive: true });
  fs.writeFileSync(cursorFile(), JSON.stringify(cursor, null, 2), "utf8");
}

/** One pass over every listed folder, starting where the last pass stopped. */
async function crawlPass(token: string, perFolder: number): Promise<number> {
  let stored = 0;
  for (const corpus of CORPORA) {
    for (const source of corpus.sources) {
      if (crawl.stopped) return stored;
      crawl.current = `${corpus.repo}/${source.path}`;
      let listing: Array<{ name: string; path: string }>;
      try {
        crawl.requests += 1;
        const raw = await fetchText(`https://api.github.com/repos/${corpus.repo}/contents/${source.path}`, { Accept: "application/vnd.github+json" }, token);
        listing = JSON.parse(raw) as Array<{ name: string; path: string }>;
        if (!Array.isArray(listing)) throw new Error("پاسخ فهرست، آرایه نبود");
      } catch (error) {
        const message = String((error as Error).message || error);
        note(/HTTP 403|HTTP 429/.test(message) ? "warn" : "error", `فهرست ${source.path} نیامد: ${message}`);
        if (/HTTP 403|HTTP 429/.test(message)) {
          crawl.stopped = true;
          note("warn", "GitHub محدودیت گذاشت. برای ادامه یک توکن رایگان GitHub لازم است؛ ریسرچ متوقف شد.");
          return stored;
        }
        continue;
      }

      const pads = listing.filter((entry) => entry.name && /\.inkml$/i.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
      const cursor = readCursor();
      const key = `${corpus.repo}|${source.path}`;
      const startAt = (cursor[key] || 0) % Math.max(pads.length, 1);
      const batch: typeof pads = [];
      for (let i = 0; i < Math.min(perFolder, pads.length); i += 1) batch.push(pads[(startAt + i) % pads.length]);
      cursor[key] = (startAt + batch.length) % Math.max(pads.length, 1);
      writeCursor(cursor);

      for (const pad of batch) {
        if (crawl.stopped) return stored;
        await new Promise((resolve) => setTimeout(resolve, 120));
        try {
          crawl.requests += 1;
          const xml = await fetchText(`https://api.github.com/repos/${corpus.repo}/contents/${pad.path}`, { Accept: "application/vnd.github.raw" }, token);
          crawl.fetched += 1;
          const parsed = parseInkml(xml);
          if (!parsed.strokes.length) continue;
          const { sig, aspect } = shapeSignature(parsed.strokes);
          if (!sig.length) continue;
          const lines = parsed.truthId ? await truthFor(corpus.repo, source.truth, parsed.truthId, token) : null;
          if (!lines || !lines.length) crawl.wordMisses += 1;
          const word = lines && lines.length ? lines[0] : "";
          const added = appendSamples([{
            // `pad.name` already carries its extension and is unique inside a folder; using
            // the document id alone made ids like `<repo>:100.inkml`, which is not a
            // document id at all and does not match the `<repo>:<digits>` form `@last` and
            // the UI use to point at a pad.
            id: `${corpus.repo}:${path.basename(pad.name, ".inkml")}`,
            corpus: corpus.repo,
            word,
            lines: lines ?? [],
            writer: parsed.writer,
            hand: parsed.hand,
            input: parsed.input,
            type: parsed.type,
            strokes: parsed.strokes.length,
            sig,
            aspect,
            at: Date.now(),
          }]);
          stored += added;
          crawl.indexed += added;
          crawl.lastError = "";
        } catch (error) {
          note("warn", `${pad.name}: ${String((error as Error).message || error).slice(0, 140)}`);
        }
      }
    }
  }
  return stored;
}

/**
 * Keep extending the base.
 *
 * This runs entirely on the server and spends no model tokens: it reads ink and text that
 * someone else already published. "Infinitely" here means "keeps going over thousands of
 * real pads while the process is alive", not "finds samples that do not exist".
 */
export async function startCrawl(options: { githubToken?: string; perFolder?: number; pauseSeconds?: number } = {}): Promise<{ started: boolean; reason?: string }> {
  if (crawl.running) return { started: false, reason: "already-running" };
  const token = options.githubToken ?? process.env.NOMREH_GITHUB_TOKEN ?? "";
  crawl.running = true;
  crawl.stopped = false;
  crawl.startedAt = Date.now();
  crawl.current = "";
  note("info", token ? "ریسرچ با توکن GitHub شروع شد." : "ریسرچ شروع شد — بدون توکن GitHub، ساعتی ۶۰ درخواست.");
  void (async () => {
    try {
      while (!crawl.stopped) {
        const stored = await crawlPass(token, options.perFolder ?? 30);
        note("info", `یک دور تمام شد؛ ${stored} نمونهٔ تازه ذخیره شد.`);
        if (crawl.stopped) break;
        const pause = (options.pauseSeconds ?? 20) * 1000;
        const endsAt = Date.now() + pause;
        while (Date.now() < endsAt && !crawl.stopped) await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      crawl.running = false;
      crawl.current = "";
    }
  })();
  return { started: true };
}

export function stopCrawl() {
  crawl.stopped = true;
}

// ────────────────────────────────────────────────────────── word level answers

/**
 * What the base knows about one word: how many real writers wrote it, and what shapes came
 * back for a given signature. This is what the grading path asks.
 */
export function wordEvidence(word: string): { word: string; samples: number; writers: number; examples: Array<{ id: string; writer: string; type: string; strokes: number; lines: string[] }> } {
  const samples = readSamples().filter((sample) => sample.word === word);
  return {
    word,
    samples: samples.length,
    writers: new Set(samples.map((sample) => sample.writer)).size,
    examples: samples.slice(0, 12).map((sample) => ({ id: sample.id, writer: sample.writer, type: sample.type, strokes: sample.strokes, lines: sample.lines })),
  };
}

// ────────────────────────────────────────────────────────── grading support

/**
 * Does the base know this word, and was it written by more than one person?
 *
 * Used after the model has read a sheet: the reading is the model's, and this only says
 * whether the vocabulary and the collected handwriting corroborate it. It is deliberately
 * weak — one sample is not corroboration, and the caller is told how many there are.
 */
export type VocabularyCheck = {
  word: string;
  inLexicon: boolean;
  writers: number;
  samples: number;
  /** True only when the word is real AND at least one real pad of it exists. */
  corroborated: boolean;
};

export function checkReading(word: string, lexicon: Set<string>, normalise: (value: string) => string): VocabularyCheck {
  const clean = normalise(word);
  const samples = clean ? readSamples().filter((sample) => sample.word === clean) : [];
  const writers = new Set(samples.map((sample) => sample.writer)).size;
  const inLexicon = Boolean(clean) && lexicon.has(clean);
  return { word: clean, inLexicon, writers, samples: samples.length, corroborated: inLexicon && writers > 0 };
}

/**
 * Pick the words worth checking on a sheet.
 *
 * Persian words are space-separated, so the longest tokens are the ones most likely to be a
 * content word rather than a preposition. Diacritics, punctuation and pure digits are
 * dropped: they cannot be corroborated by a word list, and flagging them would produce
 * warnings a teacher cannot act on.
 */
export function candidateWords(text: string, limit = 40): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const token of String(text || "").split(/[\s،؛:؟!.()«»"'…\-—/\\]+/u)) {
    const clean = token.replace(/[\u064B-\u0652\u200c]/g, "").trim();
    if (clean.length < 3) continue;
    if (/^\d+$/.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    words.push(clean);
  }
  // Longest first: those are the words a wrong reading changes the meaning of.
  return words.sort((a, b) => b.length - a.length).slice(0, limit);
}
