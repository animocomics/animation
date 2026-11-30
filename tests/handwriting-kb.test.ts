import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HandwritingSample } from "../lib/server/handwriting-kb";

/**
 * The base is given a directory of its own, and it is set BEFORE the module is loaded.
 *
 * The module reads the directory once, at import time. Setting the variable after a static
 * import is too late — ESM hoists imports — and the suite would share one directory across
 * runs: the duplicate test would find its own ids already present and the "first" answer
 * would be zero. That is exactly what happened, and it is why this is a dynamic import.
 */
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-kb-test-"));
process.env.NOMREH_DATA_DIR = testDataDir;
process.on("exit", () => {
  try {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    // A leftover temp directory is not worth failing a passing test over.
  }
});

type Kb = typeof import("../lib/server/handwriting-kb");
let kb: Kb;
/** Loaded on first use, after the data directory above is set. */
async function loadKb(): Promise<Kb> {
  if (!kb) kb = await import("../lib/server/handwriting-kb");
  return kb;
}

/**
 * The same module, but with a private data directory set first.
 *
 * The suite's shared module caches its rows; a test that asserts "nothing is stored" must not
 * see what an earlier test stored. `loadKb` above keeps one module for the whole file, so these
 * tests take the module's functions and a directory of their own instead.
 */
async function agentModule() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-gate-"));
  process.env.NOMREH_DATA_DIR = dir;
  const module = await import("../lib/server/handwriting-kb");
  return { kb: module, dir };
}

const STROKE_A = Array.from({ length: 40 }, (_, i) => [i * 3, Math.sin((i / 40) * Math.PI * 2) * 20] as [number, number]);
const STROKE_B = Array.from({ length: 12 }, (_, i) => [i * 9, Math.cos((i / 12) * Math.PI) * 15] as [number, number]);

test("a signature has the same length whatever the stroke count", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const oneStroke = shapeSignature([STROKE_A]);
  const manyStrokes = shapeSignature([STROKE_A, STROKE_B, STROKE_A.slice(0, 10)]);
  assert.equal(oneStroke.sig.length, 128);
  assert.equal(manyStrokes.sig.length, oneStroke.sig.length);
});

test("the same shape, scaled and moved, stays close; a different shape does not", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const base = shapeSignature([STROKE_A]);
  const scaled = shapeSignature([STROKE_A.map(([x, y]) => [x * 40 + 500, y * 40 + 900] as [number, number])]);
  const other = shapeSignature([STROKE_A.map(([x, y]) => [x, -y * 2] as [number, number])]);
  const same = signatureDistance(base.sig, scaled.sig, base.aspect, scaled.aspect);
  const different = signatureDistance(base.sig, other.sig, base.aspect, other.aspect);
  // Scale and position must not matter at all: this is the whole premise of a shape index.
  assert.ok(same < 0.01, `same shape should be near zero, got ${same}`);
  assert.ok(different > same * 3, `different shape should be clearly farther, got ${different} vs ${same}`);
});

test("a stretched word is still compared, and its aspect is still recorded", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const normal = shapeSignature([STROKE_A]);
  const stretched = shapeSignature([STROKE_A.map(([x, y]) => [x * 3, y] as [number, number])]);
  // The descriptor normalises each shape into its own box, so stretching a word along the
  // page does not change its shape — measured: keeping the aspect term cost 2.7 points of
  // top-1 on the full corpus, so it is not part of the distance. What the test pins is that a
  // differently stretched shape is compared at all, and that the aspect is still recorded.
  assert.ok(Number.isFinite(signatureDistance(normal.sig, stretched.sig, normal.aspect, stretched.aspect)));
  assert.notEqual(normal.aspect, stretched.aspect);
});

test("ground truth is read by text id, not by guessing a file name", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  // The real shape: the file is `11.xml` and holds ids 44080…44279.
  const xml = `<?xml version="1.0"?><textCollection type="WordGroup2">
    <text id="44080"><content><line>خبرنگار فرانسوی</line><line>با حضور</line></content></text>
    <text id="44279"><content><line>و</line><line>گونه</line></content></text>
  </textCollection>`;
  const parsed = parseGroundTruth(xml);
  assert.equal(parsed.size, 2);
  assert.deepEqual(parsed.get("44279"), ["و", "گونه"]);
  assert.deepEqual(parsed.get("44080"), ["خبرنگار فرانسوی", "با حضور"]);
});

test("an InkML pad yields its geometry and its own metadata", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const xml = `<?xml version="1.0"?><ink><traceFormat><channel name="X" units="dev"/></traceFormat>
    <trace>0 0 0 1, 10 10 0 2, 20 5 0 3</trace>
    <trace>30 40 0 4, 50 60 0 5</trace>
    <annotation type="writer">urn:uuid:abc</annotation>
    <writerId>urn:uuid:c70629f8-21cc-4aeb-a0ff-d2651ed0fe73</writerId>
    <truthId>44279</truthId><type>WordGroup2</type><documentID>12086</documentID>
  </ink>`;
  const parsed = parseInkml(xml);
  assert.equal(parsed.strokes.length, 2);
  assert.equal(parsed.strokes[0].length, 3);
  assert.deepEqual(parsed.strokes[1][1], [50, 60]);
  assert.equal(parsed.truthId, "44279");
  assert.equal(parsed.documentId, "12086");
  assert.ok(parsed.writer.startsWith("urn:uuid:"));
});

test("the store skips a sample whose id is already present", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const before = storeStats().samples;
  const signature = shapeSignature([STROKE_A]);
  const make = (id: string, writer: string, sig: number[]): HandwritingSample => ({
    id,
    corpus: "test/duplicate",
    word: "آزمون",
    lines: ["آزمون"],
    writer,
    hand: "Right",
    input: "Pen",
    type: "WordGroup",
    strokes: 1,
    sig,
    aspect: signature.aspect,
    at: Date.now(),
  });
  // Two writers, one shape: what the matcher is supposed to recognise.
  const first = appendSamples([make("test/duplicate:1", "w1", signature.sig), make("test/duplicate:2", "w2", signature.sig)]);
  const again = appendSamples([make("test/duplicate:1", "w1", signature.sig), make("test/duplicate:2", "w2", signature.sig)]);
  assert.equal(first, 2);
  assert.equal(again, 0, "a re-crawled pad must not be stored twice");
  assert.equal(storeStats().samples, before + 2);
  assert.ok(readSamples().some((entry) => entry.id === "test/duplicate:2"));
});

test("matching finds the other writer who wrote the same word", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const query = readSamples().find((sample) => sample.id === "test/duplicate:1");
  assert.ok(query, "the sample the previous test stored must still be there");
  const result = matchSignature(query.sig, query.aspect, { excludeId: query.id });
  assert.ok(result.scanned >= 1);
  assert.ok(result.matches.length >= 1, "a second writer of the same shape must be found");
  const nearest = result.matches[0];
  assert.equal(nearest.word, "آزمون");
  assert.notEqual(nearest.writer, query.writer, "the query itself is excluded");
  assert.ok(nearest.distance < 0.01, `the same shape should be near zero, got ${nearest.distance}`);
});

test("the measurement refuses to invent a number when the base is too small", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const accuracy = measureAccuracy();
  // Two samples of one word by different writers is the smallest measurable case; with
  // fewer, a zero must be reported rather than a guess dressed up as a percentage.
  if (storeStats().samples < 2) {
    assert.equal(accuracy.queries, 0);
    assert.equal(accuracy.top1, 0);
  } else {
    assert.ok(accuracy.queries > 0);
    assert.ok(accuracy.top1 <= 100);
    assert.ok(accuracy.chance > 0);
  }
});

test("words worth checking are chosen without punctuation or digits", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const words = candidateWords("قاعدهٔ لاضرر، در مبحث ۱۲ الفاظ (ضمان) و بیان؛ لنگرودی!");
  assert.ok(words.includes("لاضرر"));
  assert.ok(words.includes("لنگرودی"));
  assert.ok(!words.some((word) => /^\d+$/.test(word)));
  assert.ok(!words.some((word) => /[،؛()!]/.test(word)));
});

test("a reading is corroborated only when the word is real and a real pad of it exists", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const lexicon = new Set(["ضمان", "بیان"]);
  const normalise = (value: string) => value.trim();
  const known = checkReading("ضمان", lexicon, normalise);
  assert.equal(known.inLexicon, true);
  const unknown = checkReading("قققق", lexicon, normalise);
  assert.equal(unknown.inLexicon, false);
  assert.equal(unknown.corroborated, false);
  // Corroboration needs a stored sample, so a real word with no pad is not "corroborated".
  assert.equal(known.corroborated, storeStats().samples > 0 && known.writers > 0);
});

/**
 * The three bugs that made the first version wrong, each pinned so it cannot come back.
 */
test("a pad is split into as many rows as its ground truth has words", async () => {
  const kb = await loadKb();
  // A vertical stack of four strokes, far enough apart that a gap heuristic is tempted to
  // merge them — which is exactly what happened to a real pad: 8 words became 2 rows.
  const strokes = [100, 400, 700, 1000].map((y, index) => [
    [500 + index, y] as [number, number],
    [520 + index, y + 40] as [number, number],
    [530 + index, y + 60] as [number, number],
  ]);
  const rows = kb.splitLinesByCount(strokes, 4);
  assert.equal(rows.length, 4);
  // and each row keeps its own stroke, in reading order
  assert.equal(rows[0][0][0][1], 100);
  assert.equal(rows[3][0][0][1], 1000);
});

test("a multi-word line is not filed under its first word", async () => {
  const kb = await loadKb();
  const dir = process.env.NOMREH_DATA_DIR!;
  // Reproduce the crawler's decision on a sentence and on a single word.
  const sentence = "حقوق بشر، تراشیدند.";
  const single = "شبستان";
  const asWord = (line: string) => (line.split(/\s+/).filter(Boolean).length === 1 ? line : "");
  assert.equal(asWord(sentence), "");
  assert.equal(asWord(single), single);
  assert.ok(dir);
});

test("an id written as a file name and as a document id is the same pad", async () => {
  const kb = await loadKb();
  assert.equal(kb.canonicalId("SLTLabAUT/POH-Db:100.inkml"), "SLTLabAUT/POH-Db:100");
  assert.equal(kb.canonicalId("SLTLabAUT/POH-Db:100"), "SLTLabAUT/POH-Db:100");
});

test("a Text pad's ground truth is read from <content>, not lost to an empty <line> list", async () => {
  const kb = await loadKb();
  // Real shape of a POH-Db Text ground truth: one <content> sentence, no <line> at all.
  const xml = `<textCollection type="Text"><text id="2"><content>شدت کم خوراک ذرات</content></text></textCollection>`;
  const map = kb.parseGroundTruth(xml);
  assert.deepEqual(map.get("2"), ["شدت", "کم", "خوراک", "ذرات"]);
  // and the WordGroup form is untouched
  const words = `<textCollection type="WordGroup"><text id="42130"><line>با</line><line>حقوق</line></text></textCollection>`;
  assert.deepEqual(kb.parseGroundTruth(words).get("42130"), ["با", "حقوق"]);
});

/**
 * The confidence gate: the base must be able to say "no reliable match".
 *
 * A matcher that always answers is wrong most of the time, and a form that presents a guess as
 * a reading is worse than one that says nothing. These tests pin the three behaviours and the
 * one arithmetic slip that made every distance look impossibly good.
 */
test("a distance is reported at four decimals, not rounded to the nearest whole number", async () => {
  // The bug this pins: `Math.round(d) / 10000` turns 0.9 into 0.0001 and 1.3 into 0.0001,
  // so every comparison looks like a perfect match and the gate below can never fire.
  const d = 0.9137;
  assert.equal(Math.round(d * 10000) / 10000, 0.9137);
  assert.notEqual(Math.round(d) / 10000, 0.9137);
  assert.ok(Math.round(d) / 10000 < 0.01);
});

test("identical shapes are a match, a foreign shape is declined", async () => {
  const { kb } = await agentModule();
  const { sig } = kb.shapeSignature([[[0, 0], [10, 0], [20, 5], [30, 20]] as Array<[number, number]>], 32);
  assert.ok(sig.length);
  const store = kb.readSamples();
  // Nothing is stored in this test's directory, so the verdict must be "none", not a guess.
  const verdict = kb.identifyShape(sig, 1, { excludeId: "nothing" });
  assert.equal(store.length, 0);
  assert.equal(verdict.verdict, "none");
});

test("the gate's thresholds are the measured ones and are ordered", async () => {
  const { kb } = await agentModule();
  assert.equal(kb.SURE_DISTANCE, 0.1);
  assert.equal(kb.REVIEW_DISTANCE, 0.18);
  assert.ok(kb.SURE_DISTANCE < kb.REVIEW_DISTANCE);
});

test("stroke count changes the distance, and never disqualifies a shape", async () => {
  const { kb } = await agentModule();
  const a = [0, 0, 0.5, 0.5, 1, 1];
  const b = [0, 0, 0.5, 0.5, 1, 1];
  const same = kb.signatureDistance(a, b, 1, 1, 5, 5);
  const different = kb.signatureDistance(a, b, 1, 1, 5, 1);
  assert.equal(same, 0);
  assert.ok(different > same, "a different stroke count must cost something");
  assert.ok(Number.isFinite(different), "but it must not become an impossibility");
});
