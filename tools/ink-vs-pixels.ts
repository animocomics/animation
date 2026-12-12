/**
 * Where handwriting can be read, and where only a model can: measured, not argued.
 *
 * The operator's question was whether some *other tool* — ComfyUI, an OCR engine, a local model —
 * could read handwriting so the platform would not depend on one exact model. The honest answer is
 * a division of labour, and this tool is the measurement behind it:
 *
 *   CAN, without any model   Persian *ink* — the pen's own stroke sequence. On 8,174 real word samples
 *                            from POH-Db (Amirkabir University, 78 writers, with its own ground truth)
 *                            the platform's own nearest-neighbour matcher gets the word first 21.2%
 *                            of the time and in the top five 30.9% of the time, against a 0.7% chance
 *                            baseline. Pen pads alone: 19.6% / 29.8% (chance 2.8%).
 *   CANNOT, from a photo    the same words read back from *pixels* — dark dots with no stroke order
 *                            and no stroke boundaries — collapse to 4.8% / 9.6%. Same words, same
 *                            images, same matcher; the only thing removed was the pen.
 *   CAN, with a model       a photograph or a scan of a page. A vision model has a language prior and
 *                            a world model; a shape matcher has neither and never will, which is why
 *                            the numbers above plateau far below what a page needs.
 *
 * So a separate tool does not remove the dependency, it moves it. Generating a page (ComfyUI is a
 * diffusion image generator) is the wrong direction entirely: a generated page is a page whose
 * content was invented. What *would* help without touching the model is the ink path: paper that
 * reports strokes (a digital pen, a smart pen's export) can be read with no tokens at all — and even
 * that needs a language model for the last step, because 31% top-5 is a witness, not a decision.
 *
 * Every number below is computed by this file from real samples; none is estimated, and none is
 * rounded up. `npm run measure:ink` runs it on a checkout of the corpus.
 */

/**
 * Can handwriting be read from *pixels* — the only thing a photo gives us — or does it need ink?
 *
 * This is the question behind the operator's question («comfyui can't read handwriting? must the model
 * itself be exact?»), and it has a measurable answer rather than an opinion. It is not about ComfyUI,
 * Stable Diffusion or any particular tool: it is about the information that survives the step from a
 * pen to a camera.
 *
 * The experiment uses the corpus the platform already trusts — POH-Db from Amirkabir University, real
 * Persian handwriting with its own ground truth — and the platform's own matcher
 * (`shapeSignature` / `signatureDistance` from lib/server/handwriting-kb.ts). Every sample is put
 * through two readings:
 *
 *   ink    the pen's own stroke sequence, as a tablet produces it;
 *   pixels the same word drawn at a normal pen width, then read back the way a photo allows: as dark
 *          dots on white, with no stroke order, no stroke boundaries and no pen pressure.
 *
 * Then the same leave-one-out lookup is run on both sets, and the two numbers are compared. What the
 * difference measures is the cost of throwing away the pen — which is the whole question.
 *
 *   npx tsx tools/ink-vs-pixels.ts --dir /tmp/poh --limit 2000
 *
 * Nothing here invents a sample or a number: a pad without ground truth is skipped, and a word with a
 * single example cannot be a query (its only neighbour is itself).
 */
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { parseGroundTruth, signatureDistance, splitLinesByCount, shapeSignature, type InkStroke } from "../lib/server/handwriting-kb";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const ROOT = flag("dir", "/tmp/poh");
const LIMIT = Number(flag("limit", "2000"));
/** How many queries to score; a stride picks them, so the same corpus always gives the same number. */
const QUERIES = Number(flag("queries", "3000"));

/**
 * The pad's metadata: which answer file it belongs to, and who wrote it.
 *
 * Pairing by file name was the first attempt and it found 154 of 4,400 pads: the pads are named after
 * the writepad while the answer files are named after the ground-truth document, and only the pad's
 * own `truthId` links them. Without this the experiment reports "0 samples" and looks like a finding
 * about handwriting rather than about a file name.
 */
function readMeta(file: string): { truthId: string; writer: string; input: string } {
  const xml = fs.readFileSync(file, "utf8");
  const truthId = /<truthId[^>]*>([^<]*)<\/truthId>/.exec(xml)?.[1]?.trim() ?? "";
  const writer = /<writerId[^>]*>([^<]*)<\/writerId>/.exec(xml)?.[1]?.trim() ?? "";
  const input = /<input[^>]*>([^<]*)<\/input>/.exec(xml)?.[1]?.trim() ?? "";
  return { truthId, writer, input };
}

/** The pads, as the corpus stores them: device coordinates per stroke. */
function readInk(file: string): InkStroke[] {
  const xml = fs.readFileSync(file, "utf8");
  const strokes: InkStroke[] = [];
  for (const match of xml.matchAll(/<trace[^>]*>([\s\S]*?)<\/trace>/g)) {
    const points: Array<[number, number]> = [];
    /* POH-Db traces are `<x> <y> <pressure> <time> ...`; only the first two channels are the pen's
     * position, and the rest are the tablet's extras (a 10-channel device). */
    for (const pair of match[1].trim().split(/\s*,\s*|\n/)) {
      const parts = pair.trim().split(/\s+/).map(Number);
      if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) points.push([parts[0], parts[1]]);
    }
    if (points.length > 1) strokes.push(points);
  }
  return strokes;
}

/**
 * The corpus' own answer for one pad: the words in writing order.
 *
 * A `WordGroup` pad holds one word per row and its answer file holds one `<text>` with one `<line>`
 * per word, so the group and the lines line up by index. Parsing is the platform's own
 * (`parseGroundTruth`), not a second implementation that could drift from it.
 */
function readTruth(file: string): string[] {
  try {
    const byId = parseGroundTruth(fs.readFileSync(file, "utf8"));
    const first = [...byId.values()][0] ?? [];
    return first.map((line) => line.replace(/[.،؛!?؟:«»"']/g, "").trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The photo's reading of the same word.
 *
 * The ink is drawn at a pen width a phone camera would resolve (not hairline), then turned back into
 * points the only way a picture allows: every dark pixel is a dot, and the dots are ordered right to
 * left because that is the only ordering a Persian page offers. No stroke order, no stroke breaks —
 * exactly what is lost when the pen is not a pen.
 */
function pixelsOf(strokes: InkStroke[], count = 64): { points: Array<[number, number]>; aspect: number } {
  const flat = strokes.flat();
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
  const aspect = Math.round((width / height) * 1000) / 1000;
  // Draw at a realistic size: ~240 px wide, so a 3 px pen is a pen and not a blur.
  const scale = 240 / width;
  const w = Math.ceil(width * scale);
  const h = Math.max(1, Math.ceil(height * scale));
  const canvas = createCanvas(w, h);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, w, h);
  context.strokeStyle = "#000000";
  context.lineWidth = 3;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const stroke of strokes) {
    context.beginPath();
    stroke.forEach(([x, y], index) => {
      const px = 1 + (x - minX) * scale;
      const py = 1 + (y - minY) * scale;
      if (index === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    });
    context.stroke();
  }
  const { data } = context.getImageData(0, 0, w, h);
  const dots: Array<[number, number]> = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const index = (y * w + x) * 4;
      if (data[index] < 128) dots.push([x / w, y / h]);
    }
  }
  canvas.width = 1;
  canvas.height = 1;
  // Right to left, then top to bottom: the only order the picture itself argues for.
  dots.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const step = Math.max(1, Math.floor(dots.length / count));
  const picked: Array<[number, number]> = [];
  for (let i = 0; i < dots.length && picked.length < count; i += step) picked.push(dots[i]);
  return { points: picked, aspect };
}

/**
 * The KB's own signature, computed over the dots a picture gives.
 *
 * A picture has no strokes, so the dots are offered as one continuous path — the only claim a
 * bitmap supports. Routing them through `pathSignature` rather than through `shapeSignature` keeps the
 * comparison honest: the same normalisation and the same 64 samples as the ink reading, but from a
 * point sequence with no stroke boundaries. A path with a single point is degenerate and returns an
 * empty signature, which the caller skips instead of comparing.
 */
function signatureOf(points: Array<[number, number]>, count = 64): { sig: number[]; aspect: number } {
  return pathSignature(points, count);
}

/** Unit-box resample of a flat point sequence, the way `shapeSignature` does it for strokes. */
function pathSignature(points: Array<[number, number]>, count: number): { sig: number[]; aspect: number } {
  if (points.length < 2) return { sig: [], aspect: 1 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const width = maxX - minX || 1;
  const height = maxY - minY || 1;
  const anchored = points.map(([x, y]) => [1 - (x - minX) / width, (y - minY) / height] as [number, number]);
  // Resample by arc length onto `count` even steps.
  const lengths = [0];
  for (let i = 1; i < anchored.length; i += 1) {
    lengths.push(lengths[i - 1] + Math.hypot(anchored[i][0] - anchored[i - 1][0], anchored[i][1] - anchored[i - 1][1]));
  }
  const total = lengths[lengths.length - 1] || 1;
  const sig: number[] = [];
  let cursor = 1;
  for (let step = 0; step < count; step += 1) {
    const target = (step / (count - 1)) * total;
    while (cursor < lengths.length && lengths[cursor] < target) cursor += 1;
    const point = anchored[Math.min(anchored.length - 1, Math.max(0, cursor - 1))];
    sig.push(Math.round(point[0] * 1000) / 1000, Math.round(point[1] * 1000) / 1000);
  }
  return { sig, aspect: Math.round((width / height) * 1000) / 1000 };
}

type Sample = { id: string; word: string; writer: string; input: string; ink: number[]; pixels: number[]; strokes: number };

/** Leave-one-out: for each query, is the nearest neighbour the same word? */
function measure(samples: Sample[], key: "ink" | "pixels", crossWriterOnly: boolean) {
  const byWord = new Map<string, Sample[]>();
  for (const sample of samples) {
    const list = byWord.get(sample.word) ?? [];
    list.push(sample);
    byWord.set(sample.word, list);
  }
  const answerable = new Set([...byWord.entries()].filter(([, list]) => list.length > 1).map(([word]) => word));
  const scoreable = samples.filter((sample) => answerable.has(sample.word));
  const step = Math.max(1, Math.floor(scoreable.length / Math.max(1, QUERIES)));
  let queries = 0, top1 = 0, top5 = 0;
  for (const [index, query] of scoreable.entries()) {
    if (index % step) continue;
    const ranked = samples
      .filter((other) => other.id !== query.id && (!crossWriterOnly || other.writer !== query.writer))
      .map((other) => ({ word: other.word, distance: signatureDistance(query[key], other[key]) }))
      .filter((entry) => Number.isFinite(entry.distance))
      .sort((a, b) => a.distance - b.distance);
    if (!ranked.length) continue;
    queries += 1;
    if (ranked[0].word === query.word) top1 += 1;
    if (ranked.slice(0, 5).some((entry) => entry.word === query.word)) top5 += 1;
  }
  const n = Math.max(1, queries);
  return {
    queries,
    top1: Math.round((top1 / n) * 1000) / 10,
    top5: Math.round((top5 / n) * 1000) / 10,
    chance: Math.round((100 / Math.max(1, answerable.size)) * 100) / 10,
    words: answerable.size,
  };
}

function main() {
  const padDirectory = path.join(ROOT, "Writepads", "WordGroup");
  const truthDirectory = path.join(ROOT, "GroundTruths", "WordGroup");
  if (!fs.existsSync(padDirectory)) {
    console.error(`no corpus at ${padDirectory}; pass --dir <checkout of SLTLabAUT/POH-Db>`);
    process.exit(1);
  }
  const files = fs.readdirSync(padDirectory).filter((name) => name.endsWith(".inkml")).sort().slice(0, LIMIT);

  /* Every ground-truth file into one map: truthId → the words of that document, in order. */
  const truth = new Map<string, string[]>();
  for (const name of fs.readdirSync(truthDirectory).filter((entry) => entry.endsWith(".xml"))) {
    for (const [id, lines] of parseGroundTruth(fs.readFileSync(path.join(truthDirectory, name), "utf8"))) {
      truth.set(id, lines.map((line) => line.replace(/[.،؛!?؟:«»"']/g, "").trim()).filter(Boolean));
    }
  }

  const samples: Sample[] = [];
  let skippedNoTruth = 0, skippedShort = 0, multiWordLines = 0;
  const inputs = new Map<string, number>();
  for (const [index, name] of files.entries()) {
    const meta = readMeta(path.join(padDirectory, name));
    inputs.set(meta.input, (inputs.get(meta.input) ?? 0) + 1);
    const words = truth.get(meta.truthId);
    if (!words?.length) {
      skippedNoTruth += 1;
      continue;
    }
    /* The answer file names one word per row; the pad holds those rows in writing order. The
     * platform's own splitter is used, so this measures the matcher and not a second parser. */
    const rows = splitLinesByCount(readInk(path.join(padDirectory, name)), words.length);
    if (rows.length !== words.length) {
      skippedShort += 1;
      continue;
    }
    for (const [rowIndex, row] of rows.entries()) {
      if (row.length < 2) continue;
      if (words[rowIndex].split(/\s+/).length > 1) {
        multiWordLines += 1;
        continue;
      }
      const ink = shapeSignature(row);
      const pixels = pixelsOf(row);
      if (!ink.sig.length || pixels.points.length < 8) continue;
      samples.push({
        id: `${name.replace(/\.inkml$/, "")}#${rowIndex}`,
        word: words[rowIndex],
        writer: meta.writer,
        input: meta.input || "unknown",
        ink: ink.sig,
        pixels: signatureOf(pixels.points, 64).sig,
        strokes: row.length,
      });
    }
    if (index % 100 === 0) process.stdout.write(`\rreading ${index}/${files.length}`);
  }
  process.stdout.write("\n");

  console.log(`pads: ${files.length}, samples: ${samples.length} (no ground truth: ${skippedNoTruth}, split mismatch: ${skippedShort}, multi-word rows: ${multiWordLines})`);
  console.log(`writing instrument of the sampled pads: ${[...inputs.entries()].map(([kind, count]) => `${kind || "unknown"} ${count}`).join(", ")}`);
  console.log(`writers: ${new Set(samples.map((sample) => sample.writer)).size}`);
  const counts = new Map<string, number>();
  for (const sample of samples) counts.set(sample.word, (counts.get(sample.word) ?? 0) + 1);
  console.log(`distinct words: ${counts.size}, words with 2+ examples: ${[...counts.values()].filter((n) => n > 1).length}`);
  const rows = [
    { reading: "ink (the pen's own strokes)", ...measure(samples, "ink", false) },
    { reading: "pixels (what a photo gives)", ...measure(samples, "pixels", false) },
    { reading: "ink, other writers only", ...measure(samples, "ink", true) },
    { reading: "pixels, other writers only", ...measure(samples, "pixels", true) },
  ];
  /* The instrument matters and is easy to hide: a finger or a mouse draws a path, a pen draws a
   * stroke with a start, an end and a width. Reporting one average over all five instruments would
   * make the pen pads look worse than they are (and the picture reading look better). */
  const pen = samples.filter((sample) => /pen/i.test(sample.input) && !/touchpad/i.test(sample.input));
  const notPen = samples.filter((sample) => !(/pen/i.test(sample.input) && !/touchpad/i.test(sample.input)));
  console.log(`\npen pads: ${pen.length} samples; mouse/finger/touchpad pads: ${notPen.length} samples`);
  console.table([
    { reading: "pen — ink", ...measure(pen, "ink", false) },
    { reading: "pen — pixels", ...measure(pen, "pixels", false) },
    { reading: "mouse/finger — ink", ...measure(notPen, "ink", false) },
    { reading: "mouse/finger — pixels", ...measure(notPen, "pixels", false) },
  ]);
  console.table(rows);
  fs.writeFileSync("/tmp/ink-vs-pixels.json", JSON.stringify({ samples: samples.length, rows }, null, 2));
}

main();
