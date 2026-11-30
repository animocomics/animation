/**
 * The parts of reading a sheet that are not the model.
 *
 * Each of these is a decision about *how* a page reaches the model, and each one can be the
 * difference between a correct reading and a plausible wrong one. They are separate from the
 * provider call on purpose: the experiments have to change one thing at a time, and the app will
 * reuse exactly these functions.
 */
"use strict";

/** Persian/Arabic script letters, including the Persian-only ones. */
const FA = "\\u0621-\\u064A\\u0670-\\u06D3\\u06FA-\\u06FF";
const FA_RUN = `[${FA}\\u064B-\\u065F\\u200c]+`;

/**
 * Crop a band out of the image with ImageMagick.
 *
 * Page images from a phone are 900–3000 px wide and the handwriting is a few pixels per stroke.
 * A model given the whole page resamples it down to its own vision size and the dots on ب/ت/ث
 * disappear — which is exactly the mistake that turns «ضمان» into «بیان». Sending a band at full
 * resolution, or 2–3× of it, is the single cheapest accuracy decision there is.
 */
function crop(image, out, box, options = {}) {
  const { execFileSync } = require("child_process");
  const args = [image, "-colorspace", "sRGB"];
  if (options.grayscale) args.push("-colorspace", "Gray");
  if (options.normalize) args.push("-normalize");
  if (options.sharpen) args.push("-sharpen", `0x${options.sharpen}`);
  if (options.level) args.push("-level", options.level);
  if (options.rotate) args.push("-rotate", String(options.rotate));
  if (options.denoise) args.push("-despeckle");
  if (box && box !== "full") {
    const [w, h, x, y] = String(box).split(/[x+]/).map(Number);
    args.push("-crop", `${w}x${h}+${x}+${y}`, "+repage");
  }
  if (options.scale) args.push("-filter", "Lanczos", "-resize", `${options.scale}%`);
  args.push("-quality", "92", out);
  execFileSync("convert", args, { stdio: "ignore" });
  return out;
}

/** The size of an image, so a band can be described in its own coordinates. */
function size(image) {
  const { execFileSync } = require("child_process");
  const out = execFileSync("identify", ["-format", "%w %h", image], { encoding: "utf8" });
  const [w, h] = out.trim().split(/\s+/).map(Number);
  return { width: w, height: h };
}

/**
 * Reasoning about what was read, with no images.
 *
 * This is the half a free text model can do, and it is not a small half: deciding which of two
 * candidate words is the one a teacher in an Iranian classroom would have written is a language
 * judgment, not a vision one. What it must never be allowed to do is *invent* — so its output is
 * treated as candidates only and is checked against the vocabulary before it changes anything.
 */
function reviewPrompt(reading, unknown) {
  return [
    "تو ویراستار خوانش دست‌نویس فارسی هستی. هیچ تصویری نداری و نباید از خودت واژه بسازی.",
    "فقط دربارهٔ واژه‌هایی تصمیم بگیر که در فهرست زیر آمده‌اند.",
    "برای هر واژه یکی از این‌ها را بده:",
    "- اگر واژهٔ درست را می‌شناسی و در فهرست واژگان است، آن را با confidence: sure بده.",
    "- اگر مطمئن نیستی، هیچ نده (خالی گذاشتن درست‌ترین جواب است).",
    'پاسخ فقط JSON: {"fixes":[{"from":"...","to":"...","confidence":"sure"|"unsure"}]}',
    JSON.stringify({ unknown, reading }),
  ].join("\n");
}

/**
 * Split a line into words with their positions.
 *
 * Used for the "ask about each word separately" mode: a model asked about one word has one
 * question to answer, and a model asked about a whole page quietly drops the words it cannot
 * read. The positions are the ink's own bounding boxes, so the crops are the real words and not
 * a guess about where a word starts.
 */
/**
 * Find words in a band and cut each one.
 *
 * The cheap version of this — ImageMagick's connected components — joins every word in a band
 * into one blob, because ink in a photo of a page connects through the paper. The version that
 * works is the one the app already uses for splitting pages: a per-column ink profile, Otsu on
 * that profile, and consecutive columns grouped into words. It is the same arithmetic as
 * `lib/server/line-parts.ts` (which splits a page into lines by counting ink per row), turned
 * ninety degrees.
 *
 * Every word is cut with margin, because Persian dots sit above and below the baseline and a
 * tight box decapitates ب into ی. The crops at 2× are the point of this mode: a model asked
 * about one word, at twice the resolution, has one question and enough pixels to answer it.
 */
function linesIn(band, options = {}) {
  const { loadImage, createCanvas } = require("@napi-rs/canvas");
  const fs = require("fs");
  const path = require("path");
  const scale = options.scale ?? 2;
  const outDir = options.outDir || path.dirname(band);
  const margin = options.margin ?? 0.18;

  return loadImage(fs.readFileSync(band)).then((image) => {
    const width = image.width;
    const height = image.height;
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);

    // The threshold is measured from the image, not fixed: a phone photo of a page under a desk
    // lamp has a "white" paper around luminance 165, so a fixed 150 calls the paper ink.
    /*
     * Ink is not "dark pixels": a phone photo of a page has a lit centre, a shadowed edge, a
     * yellowish paper and a table rule that is darker than the writing. A fixed luminance
     * threshold either keeps the paper (and every word merges into one) or drops the light
     * strokes (and a line loses its dots).
     *
     * What works is comparing every pixel to the paper *around it*: an integral image gives the
     * local mean in constant time, and ink is what is clearly darker than its surroundings. This
     * is the standard binarisation used for document photos, and it is the difference between
     * "cannot find words" and "finds every word" on these three images.
     */
    const luminance = new Float32Array(width * height);
    const integral = new Float64Array((width + 1) * (height + 1));
    for (let y = 0; y < height; y += 1) {
      let rowSum = 0;
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        const value = 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
        luminance[y * width + x] = value;
        rowSum += value;
        integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + rowSum;
      }
    }
    const radius = Math.max(6, Math.round(Math.min(width, height) / 40));
    const localMean = (x, y) => {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(height - 1, y + radius);
      const sum = integral[(y1 + 1) * (width + 1) + (x1 + 1)]
        - integral[y0 * (width + 1) + (x1 + 1)]
        - integral[(y1 + 1) * (width + 1) + x0]
        + integral[y0 * (width + 1) + x0];
      return sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
    };
    const inkMask = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const value = luminance[y * width + x];
        const mean = localMean(x, y);
        inkMask[y * width + x] = value < mean - Math.max(18, mean * 0.12) ? 1 : 0;
      }
    }
    const isInk = (x, y) => inkMask[y * width + x] === 1;

    /*
     * A table rule is a row that is ink almost all the way across. Left in, it makes every column
     * look like it contains ink, so the space between two words disappears and the whole line
     * becomes one "word". Excluding those rows is the difference between working and not.
     */
    const rowInk = new Float64Array(height);
    const rowLeft = new Int32Array(height).fill(width);
    const rowRight = new Int32Array(height).fill(-1);
    for (let y = 0; y < height; y += 1) {
      let ink = 0;
      for (let x = 0; x < width; x += 1) {
        if (!isInk(x, y)) continue;
        ink += 1;
        if (x < rowLeft[y]) rowLeft[y] = x;
        if (x > rowRight[y]) rowRight[y] = x;
      }
      rowInk[y] = ink;
    }
    /*
     * A table rule is a row that is *solid* ink across most of the width. Span is the wrong test:
     * a photographed page has a dark edge on the left and speckle on the right, so almost every
     * row spans the full width even where there is no text at all. The fraction of the row that
     * is ink separates the two cleanly — a rule is 60%+, handwriting is under 30%.
     */
    /*
     * The photographed page has a blank margin around it that is darker than the paper, so a row
     * through the margin still counts a hundred dark pixels. A row belongs to the page only if it
     * has real ink on it — measured against the darkest row, because that is a row through text.
     */
    const darkest = Math.max(...rowInk, 1);
    const solid = (y) => rowInk[y] > width * 0.45;
    const hasInk = (y) => rowInk[y] > Math.max(width * 0.02, darkest * 0.12);
    const textRows = [];
    for (let y = 0; y < height; y += 1) if (!solid(y) && hasInk(y)) textRows.push(y);
    if (!textRows.length) return [];

    /*
     * Words are cut per line, not per band. Projecting a whole band onto one column profile hides
     * every gap: a column between two words in line 1 is ink in line 2. Each line is therefore
     * profiled on its own rows, which is also how a person reads a page.
     */
    /*
     * Lines are found with a valley-to-peak rule on the row profile instead of a fixed threshold:
     * handwriting rows and the blank rows between them overlap in raw counts, so any single
     * threshold either merges every line into one or discards the light strokes. A row counts as
     * part of a line when it has at least a third of the ink of the busiest row *near it*.
     */
    const smooth = new Float64Array(height);
    const window = Math.max(2, Math.round(height / 120));
    for (let y = 0; y < height; y += 1) {
      let peak = 0;
      for (let z = Math.max(0, y - window * 6); z <= Math.min(height - 1, y + window * 6); z += 1) {
        if (textRows.includes(z) && rowInk[z] > peak) peak = rowInk[z];
      }
      smooth[y] = peak;
    }
    const isLineRow = (y) => textRows.includes(y) && rowInk[y] >= Math.max(2, smooth[y] * 0.3);
    const lines = [];
    let lineStart = -1;
    let blank = 0;
    for (let y = 0; y < height; y += 1) {
      if (isLineRow(y)) {
        if (lineStart < 0) lineStart = y;
        blank = 0;
      } else if (lineStart >= 0) {
        blank += 1;
        // A gap of a third of the line's own height ends it; anything smaller is a dot or a
        // break inside a letter.
        if (blank > Math.max(3, Math.round((y - lineStart) * 0.18))) {
          lines.push({ y0: lineStart, y1: y - blank });
          lineStart = -1;
          blank = 0;
        }
      }
    }
    if (lineStart >= 0) lines.push({ y0: lineStart, y1: height - 1 - blank });

    /*
     * Lines, not words.
     *
     * Cutting one word out by projecting ink onto the horizontal axis does not work for Persian,
     * and the reason is in the script: د، ذ، ر، ز، ژ، و and ا never join the letter that follows
     * them, so the pen lifts *inside* a word. On these pages that gap is as wide as the gap
     * between two words, and any threshold that merges «دانش» splits «هر کس». A CRNN-based
     * recogniser solves this with sequence models; arithmetic cannot. So the unit here is the
     * line, which the profile finds reliably, and the rest is the model's job.
     */
    /*
     * Table rules come back as one-pixel-tall "lines", and a dot row as a two-pixel one. They are
     * not text. Lines closer together than the height of a letter are one line that a dot row cut
     * in half.
     */
    const merged = [];
    for (const line of lines) {
      if (line.y1 - line.y0 < 8) continue;
      const last = merged[merged.length - 1];
      if (last && line.y0 - last.y1 <= 4) {
        last.y1 = line.y1;
        continue;
      }
      merged.push({ ...line });
    }

    const files = [];
    for (const line of merged) {
      const span = line.y1 - line.y0 + 1;
      // The line's horizontal extent, so a crop does not carry half the page as paper.
      let left = width;
      let right = -1;
      for (let y = line.y0; y <= line.y1; y += 1) {
        for (let x = 0; x < width; x += 1) {
          if (!isInk(x, y)) continue;
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
      if (right < 0) continue;
      const padX = Math.round(span * 0.5);
      const padY = Math.round(span * 0.35);
      const box = {
        x: Math.max(0, left - padX),
        y: Math.max(0, line.y0 - padY),
        w: 0,
        h: 0,
      };
      box.w = Math.min(width - box.x, right - left + padX * 2);
      box.h = Math.min(height - box.y, span + padY * 2);
      const target = Math.min(1600, Math.max(700, box.w * scale));
      const ratio = target / box.w;
      const piece = createCanvas(Math.max(1, Math.round(box.w * ratio)), Math.max(1, Math.round(box.h * ratio)));
      const pieceContext = piece.getContext("2d");
      pieceContext.imageSmoothingEnabled = true;
      pieceContext.imageSmoothingQuality = "high";
      pieceContext.fillStyle = "#ffffff";
      pieceContext.fillRect(0, 0, piece.width, piece.height);
      pieceContext.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, piece.width, piece.height);
      const file = path.join(outDir, `line-${String(files.length + 1).padStart(2, "0")}.png`);
      fs.writeFileSync(file, piece.toBuffer("image/png"));
      files.push({ file, y0: box.y, y1: box.y + box.h, left: box.x, right: box.x + box.w, height: piece.height, width: piece.width });
    }
    return files;
  });
}

/**
 * Fold the reading onto the vocabulary.
 *
 * The measured effect of this step in an independent Arabic benchmark is the difference between
 * last place and first: raw CER 54.5% → 27–31% after normalisation and a lexicon constraint. It
 * costs nothing, it runs in milliseconds, and it is deterministic — which is why it belongs in
 * the app rather than in a prompt.
 */
function toLexicon(text, lexicon, normalise, options = {}) {
  const maxDistance = options.maxDistance ?? 1;
  const tokens = String(text || "").split(/(\s+)/);
  const applied = [];
  const kept = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = tokens[index];
    if (!raw || /^\s+$/.test(raw)) continue;
    const bare = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!bare || !new RegExp(`[${FA}]`).test(bare)) continue;
    const word = normalise(bare);
    if (lexicon.has(word)) continue;
    let best = null;
    for (const candidate of lexicon) {
      if (Math.abs(candidate.length - word.length) > maxDistance) continue;
      const distance = editDistance(word, candidate, maxDistance);
      if (distance <= maxDistance && (!best || distance < best.distance)) best = { candidate, distance };
      if (best && best.distance === 0) break;
    }
    if (!best) {
      kept.push(raw);
      continue;
    }
    const replacement = raw.replace(bare, best.candidate);
    tokens[index] = replacement;
    applied.push({ from: bare, to: best.candidate, distance: best.distance });
  }
  return { text: tokens.join(""), applied, unknown: kept };
}

/** Bounded Levenshtein: stops as soon as the distance cannot be better than `limit`. */
function editDistance(a, b, limit = 1) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

/** How close two readings are, so two modes can be compared with a number instead of an opinion. */
function similarity(a, b) {
  const words = (text) => String(text || "").split(/\s+/).filter(Boolean);
  const left = words(a);
  const right = words(b);
  if (!left.length || !right.length) return 0;
  let same = 0;
  const pool = right.slice();
  for (const word of left) {
    const at = pool.indexOf(word);
    if (at >= 0) {
      same += 1;
      pool.splice(at, 1);
    }
  }
  return (2 * same) / (left.length + right.length);
}

module.exports = { crop, size, reviewPrompt, linesIn, toLexicon, editDistance, similarity, FA_RUN };
