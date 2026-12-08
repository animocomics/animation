/**
 * Reading a PDF's own text layer, before spending a model on its pixels.
 *
 * A PDF is two different files wearing the same extension:
 *
 *  - **digital** — exported by a word processor or a maths editor. Every character is in the file,
 *    positioned by the PDF itself. A vision model reading this is guessing about pixels when the
 *    exact characters were shipped alongside them, and the guess costs tokens for nothing.
 *  - **scanned or photographed** — no text layer, or a thin one. The only reader that can help is one
 *    that can see.
 *
 * The operator's own exam paper is the first kind: seven pages, 2,300–2,700 characters each, plus the
 * official marking key on pages 5–7 with the mark for every row ("25 / 0" is a bidi-mangled 0.25).
 * Nothing about that needs eyes.
 *
 * What the text layer cannot do is decide a mark. It has no idea which of a student's scribbles sits
 * next to question 9, and a half-correct derivation is not a string. So this module claims exactly the
 * two things it can support, and refuses the third:
 *
 *  1. read the exam and its key, where the characters are the answer;
 *  2. say when a page is not text at all, so a scan is never silently "read" as an empty sheet;
 *  3. — not claimed — grade handwriting.
 *
 * `assessTextLayer` is the gate, and it is deliberately strict: a page that is mostly images, or whose
 * characters are a handful of orphaned glyphs, is reported as *not* text so the caller falls back to
 * the model's eyes instead of trusting two numbers and a stray formula.
 */

export type PdfTextPage = {
  /** 1-based page number, as the teacher counts. */
  number: number;
  /** The page's characters, in reading order as far as this file can reconstruct it. */
  text: string;
  /** Persian letters as a share of all non-space characters: a font-encoded page is nearly 1. */
  letterShare: number;
  /** Tokens that no word can be: a lone letter, a lone digit, a slash on its own. */
  brokenTokens: number;
  /**
   * True when this page's characters are words rather than formulas.
   *
   * The whole-file version of this flag was too coarse to use: one PDF holds the exam (85–91% letters,
   * readable) and the official marking key (47–63%, formulas). Refusing the file because of its last
   * three pages threw away the four exact ones and paid a vision model to guess at text that was
   * already in hand. The decision belongs to the page.
   */
  prose: boolean;
};

export type PdfTextAssessment = {
  pages: PdfTextPage[];
  /** Characters per page, averaged — 0 for a scanned document. */
  averageChars: number;
  /** True only when every page carries a real layer; a mixed document is a scan with a cover sheet. */
  usable: boolean;
  /**
   * True when every page is *prose*: letters above `TEXT_LAYER_PROSE_LETTER_SHARE`.
   *
   * The distinction is the difference between the operator's two halves of one file. Pages 1–4 are the
   * exam itself and extract at 85–91% letters — words, answerable text. Pages 5–7 are the official
   * marking key: 47–63% letters, because most of those pages are formulas, and a formula's fraction
   * bars and stacked exponents do not survive a character extraction. Reading the exam as text and the
   * key as an image is not a compromise; it is the only combination that is right for both.
   */
  prose: boolean;
  /** The first page that failed, and why, in Persian for the step log. */
  reason: string;
  /** Pages whose characters are the authoritative reading, in order. */
  prosePages: number[];
  /** Pages that have a layer but are formulas — read them with eyes, not with characters. */
  formulaPages: number[];
};

/**
 * The share of non-space characters that are Persian letters.
 *
 * A digital page sits above 0.7: it is a page of words. A scan that happens to carry a header stamps
 * out its OCR layer sits near 0. A PDF whose fonts are subset and unmapped can produce characters that
 * are letters but not words — the `brokenTokens` figure, not this one, catches that.
 */
export function persianLetterShare(text: string): number {
  const letters = (text.match(/[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/g) || []).length;
  const visible = text.replace(/\s/g, "").length;
  return visible ? Math.round((letters / visible) * 1000) / 1000 : 0;
}

/**
 * Tokens that cannot be a word: `ش ر` where the shaping split mid-word, `25 / 0` where a decimal point
 * was reordered, a lone `1` that is the tail of `10`.
 *
 * The count is a measure of *how much* the extraction is strained, not a boolean: even a good Arabic
 * extraction splits some joined letters, because the PDF stores glyph runs rather than words.
 */
export function brokenTokenCount(text: string): number {
  const tokens = text.split(/\s+/).filter(Boolean);
  let broken = 0;
  for (const token of tokens) {
    if (token.length === 1) broken += 1;
    else if (/^[\/\\.,،:؛()«»\-]+$/.test(token)) broken += 1;
  }
  return broken;
}

/**
 * Is this a page the platform may read itself?
 *
 * Two floors, both measured on the operator's pages: a real digital page carries hundreds of characters
 * and is dominated by letters. A scan falls under both — either the layer is absent entirely, or it is
 * a short OCR fragment that would be worse than no reading at all.
 */
export const TEXT_LAYER_MIN_CHARS = 200;
export const TEXT_LAYER_MIN_LETTER_SHARE = 0.45;
/** Above this, the page is prose rather than formula, and its characters are the authoritative read. */
export const TEXT_LAYER_PROSE_LETTER_SHARE = 0.8;

export function assessTextLayer(pages: Array<{ number: number; text: string }>): PdfTextAssessment {
  const measured: PdfTextPage[] = pages.map((page) => {
    const letterShare = persianLetterShare(page.text);
    return {
      number: page.number,
      text: page.text.trim(),
      letterShare,
      brokenTokens: brokenTokenCount(page.text),
      prose: page.text.trim().length >= TEXT_LAYER_MIN_CHARS && letterShare >= TEXT_LAYER_PROSE_LETTER_SHARE,
    };
  });
  const prosePages = measured.filter((page) => page.prose).map((page) => page.number);
  const formulaPages = measured.filter((page) => !page.prose).map((page) => page.number);
  const averageChars = measured.length
    ? Math.round(measured.reduce((sum, page) => sum + page.text.length, 0) / measured.length)
    : 0;
  const thin = measured.find((page) => page.text.length < TEXT_LAYER_MIN_CHARS);
  /* Per page, not per file: page 7 of a scanned booklet must not turn page 1 into a scan. */
  const unreadable = measured.find((page) => !page.prose && page.letterShare < TEXT_LAYER_MIN_LETTER_SHARE);
  const prose = measured.every((page) => page.letterShare >= TEXT_LAYER_PROSE_LETTER_SHARE);
  if (!measured.length) {
    return { pages: [], averageChars: 0, usable: false, prose: false, prosePages: [], formulaPages: [], reason: "این PDF هیچ صفحه‌ای نداشت." };
  }
  if (thin) {
    return {
      pages: measured,
      averageChars,
      prose: false,
      prosePages,
      formulaPages,
      usable: false,
      reason: `صفحهٔ ${thin.number} لایهٔ متنی ندارد یا آن‌قدر کوتاه است که خواندنش گمراه‌کننده می‌شود (${thin.text.length} نویسه)؛ این فایل اسکن یا عکس است و باید با مدل بینایی خوانده شود.`,
    };
  }
  if (unreadable) {
    return {
      pages: measured,
      averageChars,
      prose: false,
      prosePages,
      formulaPages,
      usable: false,
      reason: `صفحهٔ ${unreadable.number} نویسه دارد ولی بیشترش متن فارسی نیست (${Math.round(unreadable.letterShare * 100)}٪)؛ لایهٔ متنی این فایل قابل اعتماد نیست.`,
    };
  }
  return { pages: measured, averageChars, usable: true, prose, prosePages, formulaPages, reason: "" };
}

/**
 * How much two readings of the same page agree, as a share of shared words.
 *
 * This is the honest way to use a text layer next to a model: not "replace" and not "trust", but
 * compare. Where the two agree, the reading is as settled as this platform can make it. Where they
 * disagree, the teacher is told which words, which is a far better flag than a confidence number the
 * model invented.
 */
export function agreementRatio(a: string, b: string): { shared: number; total: number; ratio: number } {
  const words = (text: string) => new Set(String(text || "").split(/\s+/).map((word) => word.replace(/[^\u0600-\u06FFA-Za-z0-9۰-۹]/g, "")).filter((word) => word.length > 2));
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return { shared: 0, total: Math.max(left.size, right.size), ratio: 0 };
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return { shared, total: Math.max(left.size, right.size), ratio: Math.round((shared / Math.max(left.size, right.size)) * 1000) / 1000 };
}
