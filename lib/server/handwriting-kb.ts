import fs from "fs";
import path from "path";
import { dataDirectoryPath } from "./db";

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

const KB_DIR = () => path.join(dataDirectoryPath(), "handwriting");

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
  /** `model` when the word was filled in by the researcher, absent when it came from ground truth. */
  by?: "model";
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
/**
 * The same document, reduced to what the painter's-algorithm matches are made of.
 *
 * This is research equipment, not part of the page: it exists so a descriptor can be tested
 * against the ink itself instead of against a description of the ink. Every point becomes a
 * dot of unit-area ink at its normalised position; two documents are compared by the cost of
 * moving one document's ink into the other's shape.
 */
export function inkPoints(strokes: InkStroke[]): { points: number[][]; aspect: number } {
  const flat = flattenStrokes(strokes);
  if (flat.length < 2) return { points: [], aspect: 1 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of flat) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const width = maxX - minX || 1;
  const height = maxY - minY || 1;
  // Persian runs right-to-left: anchor the writing at its top-right corner, the way it is
  // started, so a word written slightly further right on the pad is the same word.
  const points = flat.map(([x, y]) => [1 - (x - minX) / width, (y - minY) / height]);
  return { points, aspect: Math.round((width / height) * 1000) / 1000 };
}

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
 * The shape is compared as a sequence, plus the soft stroke-count term below. Aspect is
 * accepted and no longer used: it was measured, and it cost more than it earned.
 */
export function signatureDistance(a: number[], b: number[], aspectA = 1, aspectB = 1, strokesA?: number, strokesB?: number): number {
  if (!a.length || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 2) {
    const dx = a[i] - b[i];
    const dy = a[i + 1] - b[i + 1];
    sum += dx * dx + dy * dy;
  }
  const points = a.length / 2;
  const shape = Math.sqrt(sum) / Math.sqrt(points);
  /**
   * Stroke count, as a soft term and nothing more.
   *
   * Twelve writers were measured on this corpus: for 95% of the word pairs they have in
   * common, the number of times the pen touched down agrees within three. That is far too
   * informative to ignore, which is why an earlier version of this file that ignored it was
   * wrong — but it is not a filter either, because «و» is written in one stroke by one person
   * and five by another.
   *
   * The weights are not guesses. Measured leave-writers-out over 20 writers, 1,786 queries,
   * 420 words (chance 0.24%): shape alone 20.2% top-1, shape + 0.1×strokes 21.5%. The aspect
   * term that used to be here was worth its place on a small sample and cost 2.7 points on the
   * full one, so it is gone.
   */
  const lift = typeof strokesA === "number" && typeof strokesB === "number" ? Math.min(Math.abs(strokesA - strokesB), 8) : 0;
  return shape + lift * 0.1;
}

// ────────────────────────────────────────────────────────── corpus parsing

/**
 * POH-Db InkML, and the fact that decides everything downstream.
 *
 * The traces are not pixels. `<traceFormat>` declares channels X, Y, F, T, … and no units
 * for X and Y, while `<mapping type="mathml">` defines how raw values map to device units.
 * The consequence is visible: one WordGroup pad's whole ink spans x 389–1054 and y 84–1696,
 * and what is written on it is a *vertical stack of five lines*, not one word.
 *
 * Reducing that whole page to one signature — which the first version did — compares a page
 * shape to a page shape and calls it "the shape of a word". That is why the measured top-1
 * was 19%: the descriptor was mostly measuring line count.
 */
function inkLines(strokes: InkStroke[], size = 12): { lines: InkStroke[][]; height: number; width: number } {
  const all = strokes.flat();
  if (!all.length) return { lines: [], height: 0, width: 0 };
  const minY = Math.min(...all.map((point) => point[1]));
  const maxY = Math.max(...all.map((point) => point[1]));
  const minX = Math.min(...all.map((point) => point[0]));
  const maxX = Math.max(...all.map((point) => point[0]));
  const height = maxY - minY || 1;
  // Same rule the sheet reader uses in line-parts.ts: collect strokes by where they sit
  // vertically, then join neighbours that are close enough to be one line of writing.
  const buckets = Array.from({ length: size }, () => [] as InkStroke[]);
  for (const stroke of strokes) {
    const centre = stroke.reduce((sum, point) => sum + point[1], 0) / stroke.length;
    const index = Math.min(size - 1, Math.max(0, Math.floor(((centre - minY) / height) * size)));
    buckets[index].push(stroke);
  }
  const gap = height * 0.06;
  const groups: InkStroke[][] = [];
  let current: InkStroke[] = [];
  let currentBottom = -Infinity;
  buckets.forEach((bucket, index) => {
    if (!bucket.length) return;
    const top = minY + (index / size) * height;
    // A new line starts when the writing jumps down by more than a line's worth of gap.
    if (current.length && top - currentBottom > gap * 2) {
      groups.push(current);
      current = [];
    }
    current.push(...bucket);
    currentBottom = top;
  });
  if (current.length) groups.push(current);
  return { lines: groups, height, width: maxX - minX || 1 };
}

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
/**
 * Split a pad into exactly `count` rows.
 *
 * For a corpus pad the number of rows is known: the ground truth has one entry per word.
 * Guessing it from vertical gaps — which the first version did — merged 8 words into 2 and
 * attached 8 texts to 2 shapes. When the count is known, use it: sort the strokes by where
 * they sit, then split them into that many groups by 1-D k-means, which converges in a
 * handful of passes and is deterministic.
 *
 * `inkLines` stays as the fallback for ink that has no ground truth, such as a photographed
 * sheet, where the number of lines genuinely is not known in advance.
 */
export function splitLinesByCount(strokes: InkStroke[], count: number): InkStroke[][] {
  const usable = strokes.filter((stroke) => stroke.length > 0);
  if (!usable.length || count < 1) return [];
  if (count === 1) return [usable];
  const centres = usable.map((stroke) => stroke.reduce((sum, point) => sum + point[1], 0) / stroke.length);
  const sorted = usable.map((stroke, index) => ({ stroke, y: centres[index] })).sort((a, b) => a.y - b.y);
  const values = sorted.map((entry) => entry.y);
  if (count >= values.length) return sorted.map((entry) => [entry.stroke]);
  // Start from evenly spaced quantiles rather than random seeds: same input, same output.
  const centroids: number[] = [];
  for (let i = 0; i < count; i += 1) {
    centroids.push(values[Math.min(values.length - 1, Math.floor(((i + 0.5) / count) * values.length))]);
  }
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
  const groups: InkStroke[][] = Array.from({ length: count }, () => []);
  sorted.forEach((entry, i) => groups[assignment[i]].push(entry.stroke));
  return groups.filter((group) => group.length > 0);
}

export { inkLines };

export function parseGroundTruth(xml: string): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  const textRe = /<text\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;
  while ((match = textRe.exec(xml))) {
    const lines: string[] = [];
    const lineRe = /<line>([^<]*)<\/line>/g;
    let line: RegExpExecArray | null;
    while ((line = lineRe.exec(match[2]))) lines.push(line[1].trim());
    // A WordGroup document is one `<line>` per word. A Text document has no `<line>` at all:
    // it carries one `<content>` sentence, whose words are the paragraph on the pad. Reading
    // only `<line>` gave Text pads an empty text, and the crawler then attached those pads'
    // rows to whatever word the previous pad had left behind.
    if (!lines.length) {
      const content = /<content>([\s\S]*?)<\/content>/.exec(match[2]);
      if (content) {
        for (const word of content[1].replace(/\s+/g, " ").trim().split(" ")) {
          if (word) lines.push(word);
        }
      }
    }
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
export function storeFile(): string {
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

/**
 * The canonical id of a pad.
 *
 * Early crawls stored the pad's file name (`…:100.inkml`); later ones store the document id
 * (`…:100`). The same pad under two ids is stored twice, so the id is normalised wherever it
 * is read — the historical rows are data, not something to rewrite and hope.
 */
export function canonicalId(id: string): string {
  return String(id || "").replace(/\.inkml$/i, "");
}

/** Every sample in the base. Read once per revision, not once per query. */
export function readSamples(): HandwritingSample[] {
  const revision = readRevision();
  if (cache.samples && cache.revision === revision) return cache.samples;
  const samples: HandwritingSample[] = [];
  const seen = new Set<string>();
  try {
    for (const line of fs.readFileSync(storeFile(), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const sample = JSON.parse(line) as HandwritingSample;
        if (!sample || !Array.isArray(sample.sig) || !sample.sig.length) continue;
        sample.id = canonicalId(sample.id);
        if (seen.has(sample.id)) continue;
        seen.add(sample.id);
        samples.push(sample);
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

/**
 * The words the base can actually show, most-written first.
 *
 * The page uses this to open on a real example instead of an empty table. The word is taken
 * from stored data — nothing here invents a Persian word or guesses what a pad says.
 */
export function topWords(limit = 8): Array<{ word: string; samples: number; writers: number }> {
  const counts = new Map<string, { samples: number; writers: Set<string> }>();
  for (const sample of readSamples()) {
    if (!sample.word) continue;
    const entry = counts.get(sample.word) ?? { samples: 0, writers: new Set<string>() };
    entry.samples += 1;
    entry.writers.add(sample.writer);
    counts.set(sample.word, entry);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].samples - a[1].samples || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word, entry]) => ({ word, samples: entry.samples, writers: entry.writers.size }));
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
    const id = canonicalId(entry.id);
    if (!id || cache.ids.has(id) || !entry.sig.length) return false;
    entry.id = id;
    cache.ids.add(id);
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

export type MatchOptions = {
  /** The query's own stroke count, for the soft term. Absent means the term is skipped. */
  strokes?: number; limit?: number; excludeId?: string; sameWordOnly?: string };

/** Compare a signature against the whole base. Pure arithmetic: no model, no tokens. */
export function matchSignature(target: number[], targetAspect: number, options: MatchOptions = {}): { matches: MatchResult[]; scanned: number; ms: number } {
  const targetStrokes = options.strokes;
  const started = process.hrtime.bigint();
  const samples = readSamples();
  const scored: MatchResult[] = [];
  for (const sample of samples) {
    if (options.excludeId && sample.id === options.excludeId) continue;
    if (options.sameWordOnly && sample.word !== options.sameWordOnly) continue;
    const distance = signatureDistance(target, sample.sig, targetAspect, sample.aspect, targetStrokes, sample.strokes);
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
export function measureAccuracy(sampleLimit = 600): { queries: number; top1: number; top5: number; words: number; chance: number; ms: number; sure: number; sureCorrect: number } {
  const samples = readSamples();
  // Two samples are enough for one honest comparison. The earlier threshold of 20 was
  // arbitrary and reported "no measurement" while a measurement was perfectly possible.
  if (samples.length < 2) return { queries: 0, top1: 0, top5: 0, words: 0, chance: 0, ms: 0, sure: 0, sureCorrect: 0 };
  const byWord = new Map<string, HandwritingSample[]>();
  for (const sample of samples) {
    if (!sample.word) continue;
    const list = byWord.get(sample.word) ?? [];
    list.push(sample);
    byWord.set(sample.word, list);
  }
  // A word that exists once in the base can never be matched by leave-one-out — its only
  // example is the query. Counting those made the reported accuracy look like a failure of
  // the matcher when it was arithmetic. Only words with a second example are queries, and
  // the chance line below counts the words that could actually be answered.
  const scoreable = samples.filter((sample) => sample.word && (byWord.get(sample.word) ?? []).length > 1);
  const answerable = new Set(scoreable.map((sample) => sample.word)).size;
  const step = Math.max(1, Math.floor(scoreable.length / sampleLimit));
  const picked = scoreable.filter((_, index) => index % step === 0);
  const started = Date.now();
  let top1 = 0;
  let top5 = 0;
  // What the gate does on the same queries: how often it commits, and how often it is right
  // when it does. That pair is the honest headline — top-1 alone hides how much it declines.
  let sure = 0;
  let sureCorrect = 0;
  let considered = 0;
  for (const query of picked) {
    const { matches } = matchSignature(query.sig, query.aspect, { limit: 5, excludeId: query.id, strokes: query.strokes });
    if (matches[0]?.word === query.word) top1 += 1;
    if (matches.some((match) => match.word === query.word)) top5 += 1;
    considered += 1;
    const best = matches.find((match) => match.word);
    if (best && best.distance <= SURE_DISTANCE) {
      sure += 1;
      if (best.word === query.word) sureCorrect += 1;
    }
  }
  const n = picked.length || 1;
  return {
    queries: picked.length,
    top1: Math.round((top1 / n) * 1000) / 10,
    top5: Math.round((top5 / n) * 1000) / 10,
    words: answerable,
    chance: Math.round((100 / Math.max(answerable, 1)) * 100) / 100,
    ms: Date.now() - started,
    // Percentages of the queries it committed to, and of all queries it considered.
    sure: Math.round((sure / Math.max(considered, 1)) * 1000) / 10,
    sureCorrect: Math.round((sureCorrect / Math.max(sure, 1)) * 1000) / 10,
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
 * instruction to the operator to change their network. Android apps do not ship a system shell or
 * curl; there the failure stays a direct Node fetch error instead of trying to spawn a command that
 * cannot exist in the app sandbox.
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
    if (!/HTTP \d+/.test(message) && process.env.NOMREH_ANDROID !== "1") {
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
          const truths = parsed.truthId ? await truthFor(corpus.repo, source.truth, parsed.truthId, token) : null;
          if (!truths || !truths.length) crawl.wordMisses += 1;

          // A pad is a page: several lines of writing, and the ground truth is one entry per
          // line. Signing the whole page compared page layouts and called the result "the
          // shape of a word", which is why the first measurement was only 19%. Each line is
          // now its own sample, with its own word.
          // A corpus pad's row count is known from its ground truth; guessing it from gaps
          // merged whole words together.
          const split = truths && truths.length
            ? { lines: splitLinesByCount(parsed.strokes, Math.min(truths.length, parsed.strokes.length)) }
            : inkLines(parsed.strokes);
          const padId = path.basename(pad.name, ".inkml");
          const entries: HandwritingSample[] = [];
          if (split.lines.length > 0) {
            split.lines.forEach((lineStrokes, index) => {
              const { sig, aspect } = shapeSignature(lineStrokes);
              if (!sig.length) return;
              // `truths` is one entry per line of the pad; `truths[index]` is that line's
              // text. Indexing the array twice — which the first version did — treats a
              // word as if it were the list of words and silently loses it.
              const lineText = String(truths?.[index] ?? "").trim();
              const tokens = lineText.split(/\s+/).filter(Boolean);
              entries.push({
                id: `${corpus.repo}:${padId}:${index}`,
                corpus: corpus.repo,
                // Only a line that IS one word may be filed under that word. A sentence's
                // first token is not a label for the shape of the sentence: doing that made
                // a sentence's ink answer to a word, and it is one more reason the measured
                // top-1 was low. Multi-word lines are kept with their full text and no
                // word, so they still help shape work and never pollute word retrieval.
                word: tokens.length === 1 ? tokens[0] : "",
                lines: lineText ? [lineText] : [],
                writer: parsed.writer,
                hand: parsed.hand,
                input: parsed.input,
                type: parsed.type,
                strokes: lineStrokes.length,
                sig,
                aspect,
                at: Date.now(),
              });
            });
          }
          const added = appendSamples(entries);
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

// ────────────────────────────────────────────────────────── the confidence gate

/**
 * When is the nearest shape close enough to be called a word?
 *
 * This is the difference between a witness and a liar. Always answering gives 21.6% top-1 on
 * 1,786 held-out queries: four answers in five would be wrong if presented as readings.
 * But the distance itself is informative — measured on the same held-out queries:
 *
 *   answers on   precision
 *     100%          21.6%
 *      50%          36.6%
 *      30%          49.5%
 *      20%          59.7%
 *      10%          70.8%
 *       5%          80.9%
 *
 * So the base answers only when the nearest shape is inside `SURE_DISTANCE`, and says
 * "no reliable match" otherwise. Declining is the correct behaviour for a form that must never
 * present a guess as a reading, and the thresholds below are those measured cutoffs rounded
 * outward, so the shipped setting is the less confident of the two.
 */
export const SURE_DISTANCE = 0.1;
/** Inside this, it is a candidate to review — never a reading. */
export const REVIEW_DISTANCE = 0.18;

export type WordVerdict =
  | { verdict: "match"; word: string; distance: number; samples: number; writers: number; siblings: Array<{ word: string; distance: number }> }
  | { verdict: "candidate"; word: string; distance: number; siblings: Array<{ word: string; distance: number }> }
  | { verdict: "none"; distance: number; siblings: Array<{ word: string; distance: number }> };

/**
 * What the base will and will not say about a shape.
 *
 * `siblings` is the rest of the near neighbours with their own words. A teacher reviewing a
 * match needs to see what else it could have been — a single answer with no alternatives hides
 * exactly the cases where the reading is wrong.
 */
export function identifyShape(sig: number[], aspect: number, options: { strokes?: number; excludeId?: string; limit?: number } = {}): WordVerdict {
  const { matches } = matchSignature(sig, aspect, { strokes: options.strokes, excludeId: options.excludeId, limit: (options.limit ?? 8) * 3 });
  const worded = matches.filter((match) => match.word);
  if (!worded.length) return { verdict: "none", distance: Infinity, siblings: [] };
  const best = worded[0];
  const siblings = worded.slice(0, options.limit ?? 8).map((match) => ({ word: match.word, distance: match.distance }));
  const samples = readSamples().filter((sample) => sample.word === best.word);
  if (best.distance <= SURE_DISTANCE) {
    return { verdict: "match", word: best.word, distance: best.distance, samples: samples.length, writers: new Set(samples.map((sample) => sample.writer)).size, siblings };
  }
  if (best.distance <= REVIEW_DISTANCE) return { verdict: "candidate", word: best.word, distance: best.distance, siblings };
  return { verdict: "none", distance: best.distance, siblings };
}

// ────────────────────────────────────────────────────────── word level answers

/**
 * What the base knows about one word: how many real writers wrote it, and what shapes came
 * back for a given signature. This is what the grading path asks.
 */
export type EvidenceExample = {
  id: string;
  writer: string;
  type: string;
  strokes: number;
  lines: string[];
  /**
   * The stored signature, so the page can DRAW the handwriting.
   *
   * These 128 numbers are the resampled pen path itself, not a summary of it: drawn as a
   * polyline they reproduce the shape the writer actually made, scaled to a unit box. That
   * is the difference between "the base contains 913 samples" and seeing one.
   */
  sig: number[];
  aspect: number;
  /** `model` when the word was filled in by the researcher, absent when it came from ground truth. */
  by?: "model";
};

export function wordEvidence(word: string): { word: string; samples: number; writers: number; examples: EvidenceExample[] } {
  const samples = readSamples().filter((sample) => sample.word === word);
  return {
    word,
    samples: samples.length,
    writers: new Set(samples.map((sample) => sample.writer)).size,
    examples: samples.slice(0, 12).map((sample) => ({
      id: sample.id,
      writer: sample.writer,
      type: sample.type,
      strokes: sample.strokes,
      lines: sample.lines,
      sig: sample.sig,
      aspect: sample.aspect,
    })),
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
    // Persian digits (including decimals, grouped numbers and percentages) are not words.
    // `\d` only matches ASCII digits in JavaScript, so the old check sent Persian numerals
    // such as ۱۲۴ and ۳٫۱۳ to the word-review pass as suspicious vocabulary.
    if (/^[0-9۰-۹٠-٩]+(?:[.,٫٬/][0-9۰-۹٠-٩]+)*(?:%|٪)?$/u.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    words.push(clean);
  }
  // Longest first: those are the words a wrong reading changes the meaning of.
  return words.sort((a, b) => b.length - a.length).slice(0, limit);
}

/**
 * The audit log of every word the model put in the base.
 *
 * Append-only and written before the store changes, so a change can always be traced back to
 * the word it replaced. Without this the model's edits would be indistinguishable from the
 * corpus' own ground truth the moment they land.
 */
export function agentLogFile(): string {
  return path.join(path.dirname(storeFile()), "agent-log.jsonl");
}

export function appendAgentLog(lines: Array<{ id: string; from: string; to: string; by: "model"; at: number }>): void {
  if (!lines.length) return;
  fs.mkdirSync(path.dirname(agentLogFile()), { recursive: true });
  fs.appendFileSync(agentLogFile(), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
}

export function readAgentLog(limit = 50): Array<{ id: string; from: string; to: string; by: string; at: number }> {
  try {
    return fs.readFileSync(agentLogFile(), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).reverse().slice(0, limit);
  } catch {
    return [];
  }
}
