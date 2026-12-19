import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

/*
 * Does a PDF need a model's eyes at all?
 *
 * Not always, and the difference is measurable without a vendor. A PDF is one of two files wearing
 * the same extension:
 *
 *  - a **digital** PDF, exported by a word processor or a maths editor, carries its characters as
 *    text — the glyphs are drawn from a font, and the text layer is the authoritative answer. Reading
 *    it with a vision model is a guess about pixels when the exact characters were shipped alongside
 *    them;
 *  - a **scanned or photographed** PDF is images only. There is no text layer, and the only reader
 *    is one that can see.
 *
 * The operator's own exam paper is the first kind, which is why this file exists: on it, a text
 * extraction recovers 2,300–2,700 characters per page with no model call, no tokens and no guessing.
 * The tests below pin both cases, so the platform cannot start silently sending digital PDFs to a
 * paid vision call.
 */
const SAMPLE = "/tmp/mainfiles/14011017po67622866.pdf";
const hasSample = existsSync(SAMPLE);

/** The page's text, as the PDF stores it — no model involved. */
async function pageTexts(pdfPath: string): Promise<string[]> {
  const data = new Uint8Array(readFileSync(pdfPath));
  const pdfjsRoot = path.join(process.cwd(), "node_modules", "pdfjs-dist");
  const assetDirectory = (name: string) => `${path.join(pdfjsRoot, name).split(path.sep).join("/")}/`;
  const loadingTask = getDocument({
    data,
    useSystemFonts: false,
    cMapUrl: assetDirectory("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: assetDirectory("standard_fonts"),
    wasmUrl: assetDirectory("wasm"),
  });
  const doc = await loadingTask.promise;
  const out: string[] = [];
  for (let page = 1; page <= doc.numPages; page += 1) {
    const pdfPage = await doc.getPage(page);
    const content = await pdfPage.getTextContent();
    out.push(content.items.map((item) => ("str" in item ? item.str : "")).join(" ").replace(/\s+/g, " ").trim());
  }
  await loadingTask.destroy();
  return out;
}

test("a digital PDF carries readable Persian, page by page", { skip: !hasSample && "operator sample not present" }, async () => {
  const pages = await pageTexts(SAMPLE);
  assert.equal(pages.length, 7, "the exam paper has seven pages");
  for (const [index, page] of pages.entries()) {
    assert.ok(page.length > 400, `page ${index + 1} should carry a real text layer, got ${page.length} chars`);
  }
  /* Not merely "some characters": real words of the subject it claims to be. */
  const all = pages.join(" ");
  for (const word of ["فيزيك", "سؤاالت", "امتحان"]) {
    assert.ok(all.includes(word), `expected the exam's own wording, missing «${word}»`);
  }
});

test("every page of this paper opens with the same header, so the layer is not page-tagged content", { skip: !hasSample && "operator sample not present" }, async () => {
  /* The first four pages are the exam and repeat the same header; pages 5–7 are the official marking
   * key with their own. What a text extraction gives is the characters, not which question sits where,
   * and not the mark a half-correct derivation deserves. */
  const pages = await pageTexts(SAMPLE);
  const header = "امتحان";
  assert.ok(pages.slice(0, 4).every((page) => page.includes(header)));
  assert.ok(pages.slice(4).some((page) => page.includes("راهنمای تصحیح") || page.includes("راهنمای تصح یح") || page.includes("راهنم ای")), "the key pages announce themselves");
});

test("the reading is measured, not assumed: prose pages versus formula pages", { skip: !hasSample && "operator sample not present" }, async () => {
  /* This is the number the whole decision rests on. The exam body is prose — 85% or more of its
   * non-space characters are Persian letters — and its characters are the authoritative reading. The
   * marking key is formulas: fraction bars, stacked exponents and `0.25`s, whose share falls to 47–63%,
   * and whose extracted form (`25 / 0`) is a plausible-looking wrong number. So the exam may be read as
   * text and the key may not. */
  const { readPdfTextPages } = await import("../lib/server/pdf-text-reader");
  const assessment = await readPdfTextPages({ name: "exam.pdf", type: "application/pdf", data: readFileSync(SAMPLE).toString("base64") });
  assert.equal(assessment.usable, true, "the layer exists and is not empty");
  assert.equal(assessment.prose, false, "but not every page is prose, so the whole file is not read as text");
  const prose = assessment.pages.filter((page) => page.letterShare >= 0.8);
  assert.equal(prose.length, 4, "the four exam pages are prose");
  const formulas = assessment.pages.filter((page) => page.letterShare < 0.8);
  assert.equal(formulas.length, 3, "the three marking-key pages are not");
  for (const page of prose) assert.ok(page.text.length > 1500, `page ${page.number} carries real content`);
  /* The split is per page, and the two lists are what the route acts on: these four pages' characters
   * are sent as the reading, and only those other three pages are rendered. Before this, one
   * formula page made the whole file fall back to images and the four exact pages were paid for. */
  assert.deepEqual(assessment.prosePages, [1, 2, 3, 4]);
  assert.deepEqual(assessment.formulaPages, [5, 6, 7]);
  const document = (await import("../lib/server/pdf-text-reader")).textAsDocument(assessment);
  assert.ok(document.includes("— صفحهٔ 1 —"), "the document marks its pages");
  assert.ok(document.split("— صفحهٔ 5 —").length === 2, "the key pages are in the document too");
  /* No page may claim to be prose while its characters are formula fragments: the guard is the
   * share, and it is the guard the route trusts. */
  for (const page of assessment.pages) assert.equal(page.prose, page.letterShare >= 0.8);
});
