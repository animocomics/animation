import path from "path";
import { assessTextLayer, type PdfTextAssessment } from "./pdf-text";

export class PdfTextReadError extends Error {
  constructor(readonly fileName: string, detail: string) {
    super(`استخراج متن از PDF «${fileName}» کامل نشد. ${detail}`);
    this.name = "PdfTextReadError";
  }
}

/**
 * Reads a PDF's own text layer, per page, in the order the PDF lays it out.
 *
 * The same pdf.js the renderer already uses, with the same cmaps and standard fonts: a Persian digital
 * PDF needs its character maps, and without them the extraction returns the glyph ids instead of the
 * letters. Nothing here decodes an image or calls a model.
 *
 * A scan is a successful read with no usable text layer. A parser or worker failure is reported
 * separately; it must not be mistaken for a successful scan and hidden behind a fallback.
 */
export async function readPdfTextPages(
  file: { name: string; type: string; data: string },
): Promise<PdfTextAssessment> {
  if (file.type !== "application/pdf") {
    return { pages: [], averageChars: 0, usable: false, prose: false, prosePages: [], formulaPages: [], reason: "این فایل PDF نیست." };
  }
  const buffer = Buffer.from(file.data, "base64");
  if (buffer.length < 10 || !buffer.subarray(0, 5).toString("ascii").startsWith("%PDF-")) {
    return { pages: [], averageChars: 0, usable: false, prose: false, prosePages: [], formulaPages: [], reason: "فایل با وجود پسوند PDF ساختار PDF ندارد." };
  }
  let loadingTask: { promise: Promise<{ numPages: number; getPage: (page: number) => Promise<{ getTextContent: () => Promise<{ items: unknown[] }> }> }>; destroy: () => Promise<void> } | undefined;
  try {
    const canvasModule = await import("@napi-rs/canvas");
    for (const [name, value] of [["DOMMatrix", canvasModule.DOMMatrix], ["ImageData", canvasModule.ImageData], ["Path2D", canvasModule.Path2D]] as const) {
      if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value, configurable: true });
    }
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjsRoot = path.join(process.cwd(), "node_modules", "pdfjs-dist");
    // Keep PDF.js directory URLs slash-terminated on Windows as well as POSIX.
    const assetDirectory = (name: string) => `${path.join(pdfjsRoot, name).split(path.sep).join("/")}/`;
    loadingTask = getDocument({
      data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      /*
       * Keep the parser's resources explicit. In the standalone server and the Windows SEA, a
       * dependency's package-relative defaults are not guaranteed to be copied by the bundler.
       * The shared asset step ships these directories and proves them before packaging.
       */
      useSystemFonts: false,
      cMapUrl: assetDirectory("cmaps"),
      cMapPacked: true,
      standardFontDataUrl: assetDirectory("standard_fonts"),
      wasmUrl: assetDirectory("wasm"),
      verbosity: 0,
    }) as unknown as NonNullable<typeof loadingTask>;
    const document = await loadingTask.promise;
    const pages: Array<{ number: number; text: string }> = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      pages.push({ number: pageNumber, text: pageText(content.items) });
    }
    await loadingTask.destroy().catch(() => undefined);
    loadingTask = undefined;
    return assessTextLayer(pages);
  } catch (error) {
    if (loadingTask) await loadingTask.destroy().catch(() => undefined);
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    // A scan is a successful extraction with no useful characters. A parser/worker failure is
    // different: treating it as a scan could turn an internal read failure into a false success.
    throw new PdfTextReadError(file.name, detail);
  }
}

/**
 * The page's text, grouped into lines by the position the PDF gave each glyph run.
 *
 * The naive answer — concatenate `items` in array order — is what produced `ش روع`, `0 12` and
 * `تضم ین` from the operator's paper: pdf.js returns glyph runs in the order the file stores them, and
 * a mixed Persian/Formula page does not store them in reading order. Sorting by `y` (descending, top of
 * page first) and then by `x` right-to-left recovers the real order of every line that is laid out in
 * one direction. A line containing a formula still interleaves the formula's fragments, so this is an
 * improvement, not a cure: the line's words are right, the maths in it is not.
 */
function pageText(items: unknown[]): string {
  type Glyph = { str: string; x: number; y: number };
  const glyphs: Glyph[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const part = item as { str?: unknown; transform?: unknown };
    if (typeof part.str !== "string" || !part.str.trim()) continue;
    const transform = Array.isArray(part.transform) ? (part.transform as number[]) : [];
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      /* No position: the only order left is the file's own. */
      glyphs.push({ str: part.str, x: glyphs.length, y: 0 });
      continue;
    }
    glyphs.push({ str: part.str, x, y });
  }
  if (!glyphs.length) return "";
  /* Lines: glyphs whose baselines are within half a line of each other. Six points is small enough to
   * keep a subscript with its line and large enough that two lines never merge. */
  const lines: Array<{ y: number; parts: Glyph[] }> = [];
  for (const glyph of [...glyphs].sort((a, b) => b.y - a.y)) {
    const line = lines.find((candidate) => Math.abs(candidate.y - glyph.y) <= 6);
    if (line) line.parts.push(glyph);
    else lines.push({ y: glyph.y, parts: [glyph] });
  }
  return lines
    .map((line) => line.parts.sort((a, b) => b.x - a.x).map((glyph) => glyph.str).join(" ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * The text of every page, as one string, with a page marker the model and the teacher can both follow.
 *
 * The marker is deliberate: a model reading this must be able to say "question 9 is on page 3", exactly
 * as it does from images, or the draft's page references become invented.
 */
export function textAsDocument(assessment: PdfTextAssessment): string {
  return assessment.pages.map((page) => `— صفحهٔ ${page.number} —\n${page.text}`).join("\n\n");
}
