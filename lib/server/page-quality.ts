/**
 * How many pixels of page does one line of handwriting get?
 *
 * This is the number that decides whether a reading is worth anything, and until now nothing
 * measured it before a request was paid for. It is computed with the same two functions the
 * importer uses — `detectLineBoxes` to find the lines, and the page's own height — so the figure
 * the teacher is shown describes the input the model will really receive.
 *
 * The three pages the operator supplied span the whole useful range:
 *
 *   essay (888×771)         → 9 line groups, 200 px per line  → reads cleanly
 *   computer sheet (540×720) → 14 line groups, 85 px per line  → reads, with effort
 *   worksheet (550×734)     → 13 line groups, 25 px per line   → guesses
 *
 * Line groups undercount single lines when two lines touch, which raises the figure; that is the
 * conservative direction, because it never declares a page unreadable that is in fact readable.
 */
import type { GradeApiRequest } from "../types";

export type PageQuality = {
  file: string;
  width: number;
  height: number;
  lines: number;
  /** Page height per detected line group — how much room a line gets. */
  pxPerLine: number;
  /**
   * The height of the ink itself, median over the detected lines.
   *
   * This is the figure that separates the operator's three pages, and page-height-per-line does not:
   * the worksheet has roomy lines (56 px of page each) but the handwriting inside them is 25 px tall
   * and faint, which is why its reading was guesses. The essay's ink is 50–70 px tall and reads.
   */
  medianInkHeight: number;
  /** How much darker the ink is than the paper, in luminance levels. */
  contrast: number;
};

const MAX_EDGE = 2000;

export async function measurePageQuality(files: GradeApiRequest["files"]): Promise<PageQuality | null> {
  // Only the first photographed page: it is the one whose quality decides whether the rest of the
  // batch is worth reading, and measuring all of them would double the cost of the check.
  const image = files.find((file) => /^image\/(jpeg|png|webp)$/.test(file.type));
  if (!image) return null;
  const canvasModule = await import("@napi-rs/canvas");
  const { detectLineBoxes } = await import("./line-parts");
  const buffer = Buffer.from(image.data, "base64");
  const decoded = await canvasModule.loadImage(buffer);
  // A huge scan is measured at a bounded size, because the per-line figure scales linearly and the
  // measurement must not take longer than the request it protects.
  const scale = Math.min(1, MAX_EDGE / Math.max(decoded.width, decoded.height));
  const width = Math.max(1, Math.round(decoded.width * scale));
  const height = Math.max(1, Math.round(decoded.height * scale));
  const canvas = canvasModule.createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.drawImage(decoded, 0, 0, width, height);
  const data = context.getImageData(0, 0, width, height).data;
  const luminance = new Uint8Array(width * height);
  for (let index = 0, offset = 0; index < luminance.length; index += 1, offset += 4) {
    luminance[index] = Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
  }
  const boxes = detectLineBoxes(luminance, width, height);
  canvas.width = 1;
  canvas.height = 1;
  const lines = boxes.length;
  const heights = boxes.map((box) => box.y1 - box.y0).sort((a, b) => a - b);
  const medianInkHeight = heights.length ? heights[Math.floor(heights.length / 2)] : 0;

  /*
   * Contrast, measured the way the eye sees it: the paper is the bright majority, the ink is the
   * dark tail. Sorting a sample of the page is enough and costs a fraction of a full histogram.
   */
  const sample: number[] = [];
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 20_000)));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) sample.push(luminance[y * width + x]);
  }
  sample.sort((a, b) => a - b);
  const paper = sample[Math.floor(sample.length * 0.85)] ?? 240;
  const ink = sample[Math.floor(sample.length * 0.03)] ?? 60;
  return {
    file: image.name || "برگه",
    width: decoded.width,
    height: decoded.height,
    lines,
    // With no line found, the whole page is one "line": that is the honest worst case, and the
    // judge above turns it into "reshoot" rather than a number.
    pxPerLine: lines ? height / lines : height,
    medianInkHeight,
    contrast: Math.max(0, paper - ink),
  };
}
