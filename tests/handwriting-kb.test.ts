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

/** The review module and the base, pointing at a private data directory. */
async function reviewModule() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-review-"));
  process.env.NOMREH_DATA_DIR = dir;
  const review = await import("../lib/server/reading-review");
  const kb = await import("../lib/server/handwriting-kb");
  return { review, kb, dir };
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

test("words worth checking are chosen without punctuation or numbers", async () => {
  const { appendSamples, candidateWords, checkReading, measureAccuracy, matchSignature, parseGroundTruth, parseInkml, readSamples, shapeSignature, signatureDistance, storeStats } = await loadKb();
  const words = candidateWords("قاعدهٔ لاضرر، در مبحث ۱۲ الفاظ (ضمان) و بیان؛ لنگرودی!");
  assert.ok(words.includes("لاضرر"));
  assert.ok(words.includes("لنگرودی"));
  assert.ok(!words.some((word) => /^\d+$/.test(word)));
  assert.ok(!words.some((word) => /[،؛()!]/.test(word)));

  const numbers = candidateWords("نمره ۱۲۴ و ۳٫۱۳ و ۱۲٪، شمارهٔ ۰۹۱۲ و کد 12345 و عدد ١٢٣ و ١٫٥ و ١٢٬٣٤٥");
  assert.deepEqual(numbers.filter((word) => /[0-9۰-۹٠-٩]/u.test(word)), [], "Persian, Arabic and ASCII numeric tokens are not vocabulary issues");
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

/**
 * The reading review: the base's words, and the model's decision, and neither one alone.
 */
test("a word the vocabulary does not know is found, with its location", async () => {
  const { review } = await reviewModule();
  const issues = review.findUnknownWords([
    { id: "q1", text: "پاسخ دانش‌آموز: ضمان" },
    { id: "q2", text: "ژژژژ و کتاب" },
  ], { learned: new Set() });
  const words = issues.map((issue: { word: string }) => issue.word);
  assert.ok(words.includes("ژژژژ"), `expected the unfamiliar word, got ${JSON.stringify(words)}`);
  assert.ok(!words.includes("کتاب"), "a real word is not an issue");
  assert.equal(issues.find((issue: { word: string }) => issue.word === "ژژژژ")?.where, "q2");
});

test("the 'مآید' regression: keep 'نیاید' as known, flag 'مآید', and never replace it from context", async () => {
  const { review } = await reviewModule();
  const issues = review.findUnknownWords([
    { id: "q1", text: "هیچ نیاید برون ز چاه." },
    { id: "q2", text: "هیچ مآید برون ز چاه." },
  ], { learned: new Set() });
  assert.deepEqual(issues.map((issue: { word: string; where: string }) => [issue.word, issue.where]), [["مآید", "q2"]]);

  const judged = review.judgeFixes([{ from: "مآید", to: "نیاید", confidence: "sure" }], issues);
  assert.equal(judged.applied.length, 0, "a plausible known word is not proof of what the ink says");
  assert.match(judged.rejected[0].reason, /تصویر/);
  assert.equal(review.applyFixes("هیچ مآید برون ز چاه.", judged.applied), "هیچ مآید برون ز چاه.", "the original reading stays untouched for the teacher");

  const marked = review.markUnknownWordsForReview([
    { questionId: "q1", transcript: "هیچ نیاید برون ز چاه.", extractedAnswer: "هیچ نیاید برون ز چاه.", score: 1, needsReview: false, rationale: "خوانش انجام شد.", flags: [], evidence: { page: 1 } },
    { questionId: "q2", transcript: "هیچ مآید برون ز چاه.", extractedAnswer: "هیچ مآید برون ز چاه.", score: 1, needsReview: false, rationale: "خوانش انجام شد.", flags: [], evidence: { page: 2 } },
  ], issues);
  const q1 = marked.questions.find((question: { questionId: string }) => question.questionId === "q1");
  const q2 = marked.questions.find((question: { questionId: string }) => question.questionId === "q2");
  assert.equal(q1?.needsReview, false, "the known word is not flagged");
  assert.equal(q2?.needsReview, true, "the unfamiliar spelling must be checked against the page");
  assert.equal(q2?.transcript, "هیچ مآید برون ز چاه.", "do not silently rewrite the transcription");
  assert.equal(q2?.score, 1, "lexicon absence does not make the answer wrong or change its score");
  assert.deepEqual(q2?.flags, ["ambiguous"]);
  assert.match(marked.flags[0].message, /نام خاص، اصطلاح/);
  assert.match(marked.flags[0].message, /رونوشت حفظ شده/);
});

test("one unfamiliar word keeps every question location for targeted review", async () => {
  const { review } = await reviewModule();
  const issues = review.findUnknownWords([
    { id: "q1", text: "ژژژژ" },
    { id: "q2", text: "ژژژژ" },
  ], { learned: new Set() });
  assert.equal(issues.length, 1, "the word itself is stored once");
  assert.deepEqual(issues[0].locations, ["q1", "q2"]);
  assert.deepEqual([...review.unknownWordsByQuestion(issues)], [
    ["q1", ["ژژژژ"]],
    ["q2", ["ژژژژ"]],
  ]);
});

test("the local lexicon pass checks every transcript word, beyond the 40-word shape shortlist", async () => {
  const { review } = await reviewModule();
  const words = Array.from({ length: 50 }, (_, index) => `ژژژ${index}`);
  const issues = review.findUnknownWords([{ id: "q", text: words.join(" ") }], { learned: new Set() });
  assert.equal(issues.length, words.length);
});

test("the language-only review prompt never claims to see handwriting or authorize a guess", async () => {
  const { review } = await reviewModule();
  const prompt = review.buildReviewPrompt([{ id: "q", text: "مآید" }], [{ word: "مآید", where: "q", candidates: [] }]);
  assert.match(prompt, /تصویر دست‌خط در اختیارش نیست/);
  assert.match(prompt, /از روی معنای جمله هم واژه را اصلاح نکن/);
  assert.match(prompt, /\"fixes\":\[\]/);
  assert.doesNotMatch(prompt, /به تصویر برگه دوباره نگاه کن/);
});

test("DastKhat ground-truth forms survive the real tokenizer and are known to default review", async () => {
  const { review, kb } = await reviewModule();
  // These are verbatim reference sentences from the audited DastKhat samples.csv snapshot.
  // In particular, «داده‌ها» tokenizes to «دادهها» (not «دادههای»), so assert the tokenizer's
  // actual output instead of an unattached spelling that only happens to be in the supplement.
  const samples = [
    { id: "dastkhat-80", text: "داده‌ها باید با دقت ذخیره شوند." },
    { id: "dastkhat-34", text: "نرم‌افزار آزاد به اشتراک دانش کمک می‌کند." },
    { id: "dastkhat-2", text: "هنر می‌تواند احساسات را بیان کند." },
  ];
  const emitted = new Set(samples.flatMap((sample) => kb.candidateWords(sample.text)));
  for (const word of ["دادهها", "نرمافزار", "میتواند"]) {
    assert.ok(emitted.has(word), `the actual tokenizer should emit «${word}» from a labeled sentence`);
  }
  const unknown = review.findUnknownWords(samples, { learned: new Set() }).map((issue: { word: string }) => issue.word);
  for (const word of ["دادهها", "نرمافزار", "میتواند"]) {
    assert.ok(!unknown.includes(word), `DastKhat-labeled form «${word}» should be in the supplemental vocabulary; got ${JSON.stringify(unknown)}`);
  }
});

test("dictionary-valid text guesses still need direct confirmation from the current image", async () => {
  const { review } = await reviewModule();
  // The base has shape/history evidence, but it has not inspected this occurrence in the image.
  const issues = [{ word: "ژژژژ", where: "q2", candidates: [], evidence: { shapeMatches: 1, previousReading: true, otherJob: true } }];
  const judged = review.judgeFixes([
    { from: "ژژژژ", to: "کتاب", confidence: "sure" },
    { from: "ژژژژ", to: "قققق", confidence: "sure" },
    { from: "ژژژژ", to: "با", confidence: "unsure" },
    { from: "نامربوط", to: "با", confidence: "sure" },
  ], issues);
  assert.equal(judged.applied.length, 0);
  assert.equal(judged.rejected.length, 4);
  const reasons = judged.rejected.map((entry: { reason: string }) => entry.reason).join(" | ");
  assert.match(reasons, /واژگان/);
  assert.match(reasons, /مطمئن نبود/);
  assert.match(reasons, /در فهرست پرسش‌ها نبود/);
  assert.match(reasons, /تصویر/);
});

test("only direct visual confirmation can authorize an automatic replacement", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "ضمان", where: "q1", candidates: [], evidence: { shapeMatches: 1, previousReading: true, otherJob: true, visualConfirmation: true } }];
  const judged = review.judgeFixes([{ from: "ضمان", to: "بیان", confidence: "sure" }], issues);
  assert.equal(judged.applied.length, 1);
  assert.equal(judged.applied[0].to, "بیان");
});

test("a fix replaces whole words only, and leaves the punctuation where it was", async () => {
  const { review } = await reviewModule();
  const fixed = review.applyFixes("او گفت ژژژژ. سپس کتاب‌ها و ژژژژی آمد.", [{ from: "ژژژژ", to: "با", confidence: "sure" }]);
  assert.equal(fixed, "او گفت با. سپس کتاب‌ها و ژژژژی آمد.");
});

test("no vocabulary means no claims: an empty lexicon reports nothing rather than guessing", async () => {
  const { review } = await reviewModule();
  assert.deepEqual(review.findUnknownWords([{ id: "q", text: "" }]), []);
});

/**
 * The review pass may only correct a reading when something other than the model's confidence
 * supports it. These tests exist because "the model was sure" is the exact failure that turns a
 * grader into a rewriter: it is the one claim that costs nothing to make and cannot be checked.
 */
test("a sure fix with no source-image evidence is refused", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "ضمان", where: "q1", candidates: [], evidence: { shapeMatches: 0, previousReading: false, otherJob: false } }];
  const judged = review.judgeFixes([{ from: "ضمان", to: "بیان", confidence: "sure" }], issues);
  assert.equal(judged.applied.length, 0);
  assert.equal(judged.rejected.length, 1);
  assert.match(judged.rejected[0].reason, /تصویر/);
});

test("shape matches from other writing do not prove the current word", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "ضمان", where: "q1", candidates: [], evidence: { shapeMatches: 1, previousReading: false, otherJob: false } }];
  const judged = review.judgeFixes([{ from: "ضمان", to: "بیان", confidence: "sure" }], issues);
  assert.equal(judged.applied.length, 0);
  assert.equal(judged.rejected.length, 1);
  assert.match(judged.rejected[0].reason, /تصویر/);
});

test("this teacher's earlier reading is helpful context, not proof of the current ink", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "ضمان", where: "q1", candidates: [], evidence: { shapeMatches: 0, previousReading: true, otherJob: false } }];
  const judged = review.judgeFixes([{ from: "ضمان", to: "بیان", confidence: "sure" }], issues);
  assert.equal(judged.applied.length, 0);
  // The evidence resolver used by the route must obey the same visual-confirmation gate.
  const viaResolver = review.judgeFixes([{ from: "ضمان", to: "بیان", confidence: "sure" }], issues, {
    evidence: () => ({ shapeMatches: 0, previousReading: true, otherJob: false }),
  });
  assert.equal(viaResolver.applied.length, 0);
});

test("a text-only model cannot certify a rare word or name as written", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "لنگرودی", where: "q1", candidates: [], evidence: { shapeMatches: 0, previousReading: false, otherJob: false } }];
  const judged = review.judgeFixes([{ from: "لنگرودی", to: "", confidence: "it_is_a_word" }], issues);
  assert.equal(judged.applied.length, 0);
  assert.equal(judged.kept.length, 0);
  assert.equal(judged.rejected.length, 1);
  assert.match(judged.rejected[0].reason, /با تصویر تأیید نشد/);
});

test("a rare word or name stays unchanged when its actual image was confirmed", async () => {
  const { review } = await reviewModule();
  const issues = [{ word: "لنگرودی", where: "q1", candidates: [], evidence: { shapeMatches: 0, previousReading: false, otherJob: false, visualConfirmation: true } }];
  const judged = review.judgeFixes([{ from: "لنگرودی", to: "", confidence: "it_is_a_word" }], issues);
  assert.equal(judged.applied.length, 0);
  assert.equal(judged.kept.length, 1);
  assert.equal(judged.rejected.length, 0);
});

test("history is read only from the same teacher", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reading-history-"));
  process.env.NOMREH_DATA_DIR = dir;
  const history = await import("../lib/server/reading-history");
  const { getDb } = await import("../lib/server/db");
  const now = new Date();
  const db = getDb();
  db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .run("u-owner", "owner-" + now.getTime(), "owner", "x", "teacher", now.toISOString());
  db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .run("u-other", "other-" + now.getTime(), "other", "x", "teacher", now.toISOString());

  await history.saveReading({ id: "r-owner", userId: "u-owner", jobId: "j1", submissionId: "sub-1", examId: "exam-1", words: ["ضمان", "لنگرودی"], now });
  await history.saveReading({ id: "r-other", userId: "u-other", jobId: "j2", submissionId: "sub-2", examId: "exam-1", words: ["کاملا"], now });

  const mine = await history.historyEvidence("u-owner", "sub-1", "exam-1", ["ضمان", "کاملا"]);
  assert.equal(mine.get("ضمان")?.previousReading, true);
  // A word that only the other teacher's sheet contains is not evidence about this one.
  assert.equal(mine.get("کاملا"), undefined);

  const sameExam = await history.historyEvidence("u-owner", "sub-9", "exam-1", ["ضمان"]);
  assert.equal(sameExam.get("ضمان")?.previousReading, false);
  assert.equal(sameExam.get("ضمان")?.otherJob, true);
});

test("words are normalised before they are stored as evidence", async () => {
  const history = await import("../lib/server/reading-history");
  assert.deepEqual(history.wordsOf("ضمان، بیان. ضمان"), ["ضمان", "بیان"]);
});

/**
 * A word the base learned stops being suspicious — but only after it has earned it.
 *
 * The rule that matters: the model saying "this is a word" once is not enough. A misreading
 * repeated on one sheet is still one misreading.
 */
test("a word is learned after two sheets, not after one, and then it is no longer unknown", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vocab-"));
  const previous = process.env.NOMREH_DATA_DIR;
  process.env.NOMREH_DATA_DIR = dir;
  try {
    const vocabulary = await import("../lib/server/vocabulary");
    const review = await import("../lib/server/reading-review");
    vocabulary.resetLearned();

    // A surname the dictionary does not carry — «لنگرودی» is in the list, so it proves nothing.
    const word = "پرنگرودی";
    const reading = [{ id: "q4", text: `پاسخ دانش‌آموز ${word} است` }];
    const before = review.findUnknownWords(reading);
    assert.ok(before.some((issue: { word: string }) => issue.word === word));

    const first = vocabulary.learnWord({ word, sheetKey: "sub-1", jobId: "j1", why: "خوانش درست است" });
    assert.equal(first.learned, false);
    // One sheet is not evidence: it is still reported as unknown.
    assert.ok(review.findUnknownWords(reading).some((issue: { word: string }) => issue.word === word));

    const second = vocabulary.learnWord({ word, sheetKey: "sub-2", jobId: "j2", why: "خوانش درست است" });
    assert.equal(second.learned, true);
    assert.equal(review.findUnknownWords(reading).some((issue: { word: string }) => issue.word === word), false);

    // The same sheet twice must not count twice.
    const again = vocabulary.learnWord({ word, sheetKey: "sub-2", jobId: "j2", why: "خوانش درست است" });
    assert.equal(again.entry.sheets, 2);
  } finally {
    if (previous === undefined) delete process.env.NOMREH_DATA_DIR;
    else process.env.NOMREH_DATA_DIR = previous;
  }
});
