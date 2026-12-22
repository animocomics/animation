import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import { gradingAttachmentManifest, gradingAttachmentSource, prepareGradingAttachments } from "../lib/server/grading-attachments";
import { preparePageImages, prepareProviderFiles, renderPdfToVisionFiles } from "../lib/server/pdf-vision";
import { PdfTextReadError, readPdfTextPages } from "../lib/server/pdf-text-reader";
import { planProviderFileBatches, runProviderFileBatches } from "../lib/server/provider-file-batches";
import { callProvider, ProviderError } from "../lib/server/providers";
import type { GradeApiRequest } from "../lib/types";

async function makePdf(pageCount: number, scanned = false): Promise<GradeApiRequest["files"][number]> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const page = document.addPage([612, 792]);
    page.drawText(`Nomreh exam - page ${pageNumber}`, { x: 70, y: 700, size: 24, font });
    page.drawText("1) Mitochondria   2) Cell   3) ATP = 36", { x: 70, y: 640, size: 16, font });
    if (scanned) {
      const canvas = createCanvas(900, 420);
      const context = canvas.getContext("2d");
      context.fillStyle = "#eef7f5"; context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#146c64"; context.fillRect(40, 40, 820, 120);
      context.fillStyle = "#1d3557"; context.fillRect(40, 210, 600, 24); context.fillRect(40, 270, 760, 24);
      const image = await document.embedJpg(canvas.toBuffer("image/jpeg", 90));
      page.drawImage(image, { x: 55, y: 160, width: 500, height: 233 });
    }
  }
  return { name: "exam.pdf", type: "application/pdf", data: Buffer.from(await document.save()).toString("base64") };
}

async function makeDenseScanPdf(pageCount: number): Promise<GradeApiRequest["files"][number]> {
  const document = await PDFDocument.create();
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const canvas = createCanvas(1200, 1600);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#111";
    context.font = "bold 24px sans-serif";
    for (let line = 0; line < 40; line += 1) {
      context.fillText(`Question ${line + 1}: write the complete physics answer.`, 70, 40 + line * 38);
    }
    const image = await document.embedJpg(canvas.toBuffer("image/jpeg", 92));
    const page = document.addPage([612, 792]);
    page.drawImage(image, { x: 0, y: 0, width: 612, height: 792 });
  }
  return { name: "dense-scan.pdf", type: "application/pdf", data: Buffer.from(await document.save()).toString("base64") };
}

/** Ink in a rendered page: pixels dark enough to be print rather than paper. */
async function inkOf(base64: string): Promise<number> {
  const image = await loadImage(Buffer.from(base64, "base64"));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let dark = 0;
  for (let index = 0; index < data.length; index += 4) if (data[index] < 100) dark += 1;
  return dark;
}

/**
 * A typed page must reach the model with its text on it.
 *
 * This is the test that was missing for a long time, and the bug it catches is the worst kind: a
 * rendered page with no text still produced a 51 KB JPEG that passed every size assertion, so the
 * model was asked to grade blank paper. `useSystemFonts: true` made pdf.js request each glyph's
 * outline before the font had resolved, log a warning, and skip the glyph; the rules, boxes and
 * scanned images on the page still drew, which is why the file looked plausible.
 *
 * The assertions are on what a model would actually see: ink on the page, and pages that differ
 * from one another. Counting bytes proves neither.
 */
test("a typed page renders its text, not a blank sheet", async () => {
  const output = await renderPdfToVisionFiles(await makePdf(3), 30);
  assert.equal(output.length, 3);
  const ink = await Promise.all(output.map((file) => inkOf(file.data)));
  for (const [index, dark] of ink.entries()) {
    /* Eight lines of 16-24 px text at 3000 px width land well above 1000 dark pixels; a blank page
     * is 0, and the failure mode this guards against was exactly 0. */
    assert.ok(dark > 500, `page ${index + 1} rendered almost blank (${dark} dark pixels)`);
  }
  /* Each page says a different page number, so identical output means the renderer reused one page
   * for all of them — the other way a page can be "lost" without any error. */
  const distinct = new Set(output.map((file) => file.data));
  assert.equal(distinct.size, 3, "each page must render its own content");
});

test("DeepSeek PDF preprocessing renders scanned/image and vector pages to readable high-resolution JPEGs", async () => {
  const output = await renderPdfToVisionFiles(await makePdf(2, true), 30);
  assert.equal(output.length, 2);
  assert.deepEqual(output.map((file) => file.type), ["image/jpeg", "image/jpeg"]);
  assert.match(output[0].name, /صفحه 1/);
  assert.match(output[1].name, /صفحه 2/);
  for (const file of output) {
    const bytes = Buffer.from(file.data, "base64");
    assert.equal(bytes[0], 0xff); assert.equal(bytes[1], 0xd8); assert.equal(bytes[2], 0xff);
    const image = await loadImage(bytes);
    assert.ok(image.width >= 1200 && image.height >= 1500, `${image.width}x${image.height}`);
    assert.ok(bytes.length > 10_000);
  }
});

test("the PDF render engine environment setting can force PDFium", async () => {
  const saved = process.env.NOMREH_PDF_RENDER_ENGINE;
  try {
    process.env.NOMREH_PDF_RENDER_ENGINE = "pdfium";
    const output = await renderPdfToVisionFiles(await makePdf(1), 30);
    assert.equal(output.length, 1);
    assert.ok(await inkOf(output[0]!.data) > 500);
  } finally {
    if (saved === undefined) delete process.env.NOMREH_PDF_RENDER_ENGINE; else process.env.NOMREH_PDF_RENDER_ENGINE = saved;
  }
});

test("PDFium preserves embedded page rotation and the existing rendered orientation", async () => {
  const saved = process.env.NOMREH_PAGE_RENDER_DPI;
  try {
    process.env.NOMREH_PAGE_RENDER_DPI = "72";
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([72, 36]);
    page.drawText("rotated page", { x: 2, y: 16, size: 6, font });
    page.setRotation(degrees(90));
    const file = { name: "rotated.pdf", type: "application/pdf", data: Buffer.from(await document.save()).toString("base64") };
    const [rendered] = await renderPdfToVisionFiles(file, 1, undefined, { renderEngine: "pdfium" });
    assert.ok(rendered);
    const image = await loadImage(Buffer.from(rendered.data, "base64"));
    assert.equal(image.width, 36);
    assert.equal(image.height, 72);
    assert.ok(await inkOf(rendered.data) > 10, "rotated text must remain visible after PDFium rendering");
  } finally {
    if (saved === undefined) delete process.env.NOMREH_PAGE_RENDER_DPI; else process.env.NOMREH_PAGE_RENDER_DPI = saved;
  }
});

test("PDFium renders every page of the checked-in real infographic PDF", async () => {
  const savedDpi = process.env.NOMREH_PAGE_RENDER_DPI;
  try {
    process.env.NOMREH_PAGE_RENDER_DPI = "72";
    const source = await readFile(path.join(process.cwd(), "presentation", "nomreh-infographic.pdf"));
    const file = { name: "nomreh-infographic.pdf", type: "application/pdf", data: source.toString("base64") };
    const rendered = await renderPdfToVisionFiles(file, 30, undefined, { renderEngine: "pdfium" });
    assert.equal(rendered.length, 2);
    assert.deepEqual(rendered.map((item) => Number(/صفحه (\d+)/.exec(item.name)?.[1])), [1, 2]);
    for (const item of rendered) {
      assert.equal(item.type, "image/jpeg");
      const image = await loadImage(Buffer.from(item.data, "base64"));
      assert.ok(image.width > 500 && image.height > 500, `${item.name}: ${image.width}x${image.height}`);
      assert.ok(await inkOf(item.data) > 500, `${item.name} from the real PDF must not be blank`);
    }
  } finally {
    if (savedDpi === undefined) delete process.env.NOMREH_PAGE_RENDER_DPI; else process.env.NOMREH_PAGE_RENDER_DPI = savedDpi;
  }
});

test("PDFium and default PDF.js paths render every mixed vector-and-scan page in order", async () => {
  const file = await makePdf(3, true);
  const output = await renderPdfToVisionFiles(file, 30, undefined, { renderEngine: "pdfium" });
  assert.equal(output.length, 3);
  assert.deepEqual(output.map((item) => Number(/صفحه (\d+)/.exec(item.name)?.[1])), [1, 2, 3]);
  assert.ok(output.every((item) => item.type === "image/jpeg"));
  for (const item of output) assert.ok(await inkOf(item.data) > 500, `${item.name} must contain visible page content`);

  const selected = await renderPdfToVisionFiles(file, 30, [3, 1, 3], { renderEngine: "pdfium" });
  assert.deepEqual(selected.map((item) => Number(/صفحه (\d+)/.exec(item.name)?.[1])), [1, 3]);
  const single = await renderPdfToVisionFiles(file, 30, 2, { renderEngine: "pdfium" });
  assert.equal(single.length, 1);
  assert.match(single[0]!.name, /صفحه 2/);

  const previous = process.env.NOMREH_PDF_RENDER_ENGINE;
  try {
    process.env.NOMREH_PDF_RENDER_ENGINE = "pdfjs";
    const recovered = await renderPdfToVisionFiles(file, 30);
    assert.equal(recovered.length, 3);
    assert.deepEqual(recovered.map((item) => Number(/صفحه (\d+)/.exec(item.name)?.[1])), [1, 2, 3]);
    for (const item of recovered) assert.ok(await inkOf(item.data) > 500, `${item.name} must be complete after fallback`);
  } finally {
    if (previous === undefined) delete process.env.NOMREH_PDF_RENDER_ENGINE; else process.env.NOMREH_PDF_RENDER_ENGINE = previous;
  }
});

test("an image-only PDF has no usable text, but its pages still render locally for vision", async () => {
  const source = await makeDenseScanPdf(2);
  const assessment = await readPdfTextPages(source);
  assert.equal(assessment.usable, false);
  assert.deepEqual(assessment.prosePages, []);
  assert.match(assessment.reason, /لایهٔ متنی ندارد/);

  const prepared = await preparePageImages(source, { provider: "deepseek", maxParts: 1, lineParts: 1, maxTotalParts: 2 });
  assert.equal(prepared.length, 2);
  assert.deepEqual(prepared.map((file) => Number(/صفحه (\d+)/.exec(file.name)?.[1])), [1, 2]);
  assert.ok(prepared.every((file) => file.type === "image/jpeg"));
});

test("authenticated page preview can render one requested page without converting the whole PDF", async () => {
  const output = await renderPdfToVisionFiles(await makePdf(2), 1, 2);
  assert.equal(output.length, 1);
  assert.match(output[0].name, /صفحه 2/);
  assert.equal(output[0].type, "image/jpeg");
});

test("only the chosen pages are rendered, so a file read as text costs no image", async () => {
  /* The hybrid import reads a page's characters where they are exact and renders only the formula
   * pages. That is worth nothing if the renderer quietly renders everything: on the operator's paper
   * it would send seven page-images instead of three. */
  const output = await renderPdfToVisionFiles(await makePdf(5), 30, [2, 4], { renderEngine: "pdfium" });
  assert.deepEqual(output.map((file) => (/صفحه (\d+)/.exec(file.name) || [])[1]), ["2", "4"]);
  const prepared = await prepareProviderFiles([await makePdf(5)], "deepseek", { convertAllPdfs: true, onlyPages: [3] });
  assert.equal(prepared.length, 1);
  assert.match(prepared[0].name, /صفحه 3/);
  assert.deepEqual(await renderPdfToVisionFiles(await makePdf(3), 30, []), []);
});

test("every page of a PDF reaches the model, not only the first", async () => {
  /* The importer took `[0]` of the converted list: a seven-page exam paper was sent to the model as
   * page 1, with pages 2–7 — every question but the first, and the whole marking key — missing from
   * the draft while the panel reported the read as finished. Measured here by page number, because
   * "some images were returned" was true before the fix as well. */
  const prepared = await preparePageImages(await makePdf(4), { provider: "deepseek", maxParts: 6, lineParts: 6 });
  const pages = new Set(prepared.map((file) => (/(صفحه \d+)/.exec(file.name) || [])[1]));
  assert.deepEqual([...pages].sort(), ["صفحه 1", "صفحه 2", "صفحه 3", "صفحه 4"]);
  assert.ok(prepared.length >= 4, `expected at least one image per page, got ${prepared.length}`);
  /* The order is the teacher's order: the manifest is built from it. */
  const order = prepared.map((file) => (/(\d+)/.exec(/(صفحه \d+)/.exec(file.name)?.[1] || "") || [])[1]);
  assert.deepEqual(order, [...order].sort((a, b) => Number(a) - Number(b)));
});

test("grading raster pages keep their original upload index and page in an explicit manifest", async () => {
  const prepared = await prepareGradingAttachments(
    [await makePdf(2), await makePdf(1)],
    "deepseek",
    { precise: false, convertAllPdfs: true },
  );
  assert.deepEqual(prepared.map((file) => gradingAttachmentSource(file.name)), [
    { sourceFile: 1, page: 1, part: null, partCount: null },
    { sourceFile: 1, page: 2, part: null, partCount: null },
    { sourceFile: 2, page: 1, part: null, partCount: null },
  ]);
  const manifest = gradingAttachmentManifest(prepared);
  assert.match(manifest, /پیوست 3، فایل مبدأ 2، صفحه 1/);
});

test("balanced raster-gateway audit sends only evidenced whole PDF pages", async () => {
  const prepared = await prepareGradingAttachments(
    [await makePdf(2), await makePdf(4)],
    "openrouter",
    {
      precise: false,
      convertAllPdfs: true,
      selectedSourcePages: new Map([[2, [3]]]),
    },
  );
  assert.deepEqual(prepared.map((file) => gradingAttachmentSource(file.name)), [
    { sourceFile: 2, page: 3, part: null, partCount: null },
  ]);
});

test("precise recheck crops only the evidenced PDF page and keeps its original file index", async () => {
  const prepared = await prepareGradingAttachments(
    [await makePdf(2), await makePdf(4)],
    "openrouter",
    {
      precise: true,
      convertAllPdfs: true,
      selectedSourcePages: new Map([[2, [3]]]),
    },
  );
  assert.ok(prepared.length > 0);
  assert.deepEqual(
    [...new Set(prepared.map((file) => gradingAttachmentSource(file.name).sourceFile))],
    [2],
  );
  assert.deepEqual(
    [...new Set(prepared.map((file) => gradingAttachmentSource(file.name).page))],
    [3],
  );
});

test("precise recheck crops a known image source without inventing a PDF page number", async () => {
  const canvas = createCanvas(1200, 1600);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#111";
  for (let line = 0; line < 18; line += 1) {
    const y = 80 + line * 78;
    for (let glyph = 0; glyph < 24; glyph += 1) {
      const x = 70 + glyph * 34;
      context.fillRect(x, y + (glyph % 3) * 3, 18, 28);
      if (glyph % 4 === 0) context.fillRect(x + 5, y - 7, 5, 5);
    }
  }
  const image: GradeApiRequest["files"][number] = {
    name: "student.jpg",
    type: "image/jpeg",
    data: canvas.toBuffer("image/jpeg", 90).toString("base64"),
  };
  const prepared = await prepareGradingAttachments([image], "openrouter", {
    precise: true,
    convertAllPdfs: true,
    selectedSourcePages: new Map([[1, [1]]]),
  });
  assert.ok(prepared.length > 1, "a known image source should receive bounded close-up crops on a precise recheck");
  assert.deepEqual([...new Set(prepared.map((file) => gradingAttachmentSource(file.name).sourceFile))], [1]);
  assert.deepEqual([...new Set(prepared.map((file) => gradingAttachmentSource(file.name).page))], [null]);
  assert.ok(prepared.every((file) => gradingAttachmentSource(file.name).part !== null));
});

test("ambiguous PDF evidence widens to full pages without making expensive page crops", async () => {
  const prepared = await prepareGradingAttachments(
    [await makePdf(2)],
    "openrouter",
    {
      precise: true,
      convertAllPdfs: true,
      selectedSourcePages: new Map([[1, null]]),
    },
  );
  assert.deepEqual(prepared.map((file) => gradingAttachmentSource(file.name)), [
    { sourceFile: 1, page: 1, part: null, partCount: null },
    { sourceFile: 1, page: 2, part: null, partCount: null },
  ]);
});

test("question-import jobs render PDFs above the legacy 50/60 caps and batch every page in order", async () => {
  const pageCount = 65;
  const prepared = await preparePageImages(await makePdf(pageCount), {
    provider: "deepseek",
    maxParts: 1,
    lineParts: 1,
    maxTotalParts: pageCount,
  });
  assert.equal(prepared.length, pageCount, "the import-only path must render beyond the legacy 50-page and 60-image ceilings");
  const manifest = prepared.map((file, index) => ({ file: index + 1, sourceFile: 1, name: file.name, role: "فقط سؤال" }));
  const seen: string[] = [];
  const job = await runProviderFileBatches({
    provider: "deepseek",
    files: prepared,
    manifest,
    buildPrompt: (batchManifest, batchIndex, batchCount) => JSON.stringify({ batchIndex, batchCount, manifest: batchManifest }),
    call: async ({ files, prompt }) => {
      assert.ok(files.length <= 5, "respect the provider's per-request image cap");
      const promptManifest = JSON.parse(prompt) as { manifest: Array<{ name: string }> };
      assert.deepEqual(promptManifest.manifest.map((entry) => entry.name), files.map((file) => file.name));
      seen.push(...files.map((file) => file.name));
      return files.map((file) => file.name);
    },
  });
  assert.equal(job.batches.length, 13);
  assert.deepEqual(seen, prepared.map((file) => file.name), "all 65 page images must be submitted exactly once and in order");
  assert.deepEqual(job.responses.flat(), prepared.map((file) => file.name));
});

test("PDFs above the former 200-page ceiling are read through their last page", async () => {
  const file = await makePdf(201);
  const assessment = await readPdfTextPages(file);
  assert.equal(assessment.pages.length, 201, "text extraction must visit every page without a page-count refusal");
  assert.equal(assessment.pages.at(-1)?.number, 201);

  // Deliberately pass one available slot: the legacy argument is not a PDF page-count cap.
  const lastPage = await renderPdfToVisionFiles(file, 1, 201);
  assert.equal(lastPage.length, 1);
  assert.match(lastPage[0].name, /صفحه 201/);
});

test("former page-count environment settings cannot truncate or reject PDF rendering", async () => {
  const saved = {
    pages: process.env.NOMREH_MAX_PDF_PAGES,
    files: process.env.NOMREH_MAX_VISION_FILES,
  };
  try {
    process.env.NOMREH_MAX_PDF_PAGES = "1";
    process.env.NOMREH_MAX_VISION_FILES = "1";
    const file = await makePdf(7);
    const output = await renderPdfToVisionFiles(file, 1);
    assert.equal(output.length, 7);
    assert.match(output[0].name, /صفحه 1/);
    assert.match(output[6].name, /صفحه 7/);
  } finally {
    if (saved.pages === undefined) delete process.env.NOMREH_MAX_PDF_PAGES;
    else process.env.NOMREH_MAX_PDF_PAGES = saved.pages;
    if (saved.files === undefined) delete process.env.NOMREH_MAX_VISION_FILES;
    else process.env.NOMREH_MAX_VISION_FILES = saved.files;
  }
});

test("a five-page combined PDF stays at one full-page image per page and fits one GapGPT request", async () => {
  const prepared = await preparePageImages(await makePdf(5), {
    provider: "gapgpt",
    maxParts: 1,
    lineParts: 1,
  });
  assert.equal(prepared.length, 5, "combined reading must not multiply the five PDF pages into line crops");
  assert.deepEqual(prepared.map((file) => Number(/صفحه (\d+)/.exec(file.name)?.[1])), [1, 2, 3, 4, 5]);
  const manifest = prepared.map((file, index) => ({ file: index + 1, sourceFile: 1, name: file.name, role: "سؤال و کلید با هم" }));
  const batches = planProviderFileBatches(prepared, manifest, { maxFiles: 5, maxBytes: 24 * 1024 * 1024 });
  assert.equal(batches.length, 1, "five original pages fit GapGPT's five-image cap without an extra key pass");
  assert.equal(batches[0].files.length, 5);
});

test("a dense five-page scan shares the image-part budget without dropping any PDF page", async () => {
  const prepared = await preparePageImages(await makeDenseScanPdf(5), {
    provider: "deepseek",
    maxParts: 6,
    lineParts: 24,
    maxTotalParts: 36,
  });
  const perPage = new Map<number, number>();
  for (const file of prepared) {
    const pageNumber = Number(/صفحه (\d+)/.exec(file.name)?.[1]);
    assert.ok(Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= 5, `missing page identity: ${file.name}`);
    perPage.set(pageNumber, (perPage.get(pageNumber) ?? 0) + 1);
    assert.equal(file.type, "image/jpeg");
  }
  assert.ok(prepared.length <= 36, `the per-source budget was exceeded: ${prepared.length} image parts`);
  assert.deepEqual([...perPage.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.ok([...perPage.values()].every((parts) => parts >= 1), "each PDF page must reach the model at least once");

  const manifest = prepared.map((file, index) => ({ file: index + 1, sourceFile: 1, name: file.name, role: "سؤال و کلید با هم" }));
  const batches = planProviderFileBatches(prepared, manifest, { maxFiles: 5, maxBytes: 24 * 1024 * 1024 });
  assert.ok(batches.length > 1, "a dense scan must be split for providers that accept at most five images per request");
  assert.ok(batches.every((batch) => batch.files.length <= 5), "no provider request may exceed its five-image limit");
  assert.deepEqual(batches.flatMap((batch) => batch.indexes), prepared.map((_, index) => index), "every prepared image must be sent once and in order");
  assert.deepEqual(batches.flatMap((batch) => batch.files.map((file) => file.name)), prepared.map((file) => file.name));
});

test("chat-vision providers change PDF input; original images and direct-PDF providers stay untouched", async () => {
  const image: GradeApiRequest["files"][number] = { name: "page.png", type: "image/png", data: "cG5nLXRlc3QtZGF0YQ==" };
  const input = [image, await makePdf(1)];
  for (const provider of ["deepseek", "zai", "minimax", "inkling", "mistral"] as const) {
    const converted = await prepareProviderFiles(input, provider);
    assert.equal(converted.length, 2);
    assert.equal(converted[0], image);
    assert.equal(converted[1].type, "image/jpeg");
  }
  assert.equal(await prepareProviderFiles(input, "openai"), input);
  assert.equal(await prepareProviderFiles(input, "gemini"), input);
});

test("question/key import can explicitly convert a five-page PDF before provider upload", async () => {
  const converted = await prepareProviderFiles([await makePdf(5)], "openai", { convertAllPdfs: true });
  assert.equal(converted.length, 5);
  assert.ok(converted.every((file) => file.type === "image/jpeg"));
  assert.match(converted[4].name, /صفحه 5/);
});

test("converted PDF reaches the DeepSeek adapter as JPEG images, never as input_file", async () => {
  const originalFetch = globalThis.fetch;
  let attachmentCount = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const content = body.input[0].content as Array<{ type: string; image_url?: string }>;
    const images = content.filter((part) => part.type === "input_image");
    attachmentCount = images.length;
    assert.equal(images.length, 2);
    assert.ok(images.every((part) => part.image_url?.startsWith("data:image/jpeg;base64,")));
    assert.equal(content.filter((part) => part.type === "input_file").length, 0);
    return Response.json({ output_text: JSON.stringify({ detectedStudentName: "", detectedClassName: "", identityConfidence: 0, summary: "آزمون اتصال", strengths: [], improvements: [], overallConfidence: 0.9, questions: [], flags: [] }) });
  }) as typeof fetch;
  try {
    const converted = await prepareProviderFiles([await makePdf(2)], "deepseek");
    await callProvider({ provider: "deepseek", model: "deepseek-flash", apiKey: "test-deepseek-key", prompt: "prompt", files: converted });
    assert.equal(attachmentCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("converted PDF reaches Z.AI GLM as JPEG image_url parts, never as a PDF", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const content = body.messages[1].content as Array<{ type: string; image_url?: { url?: string } }>;
    const images = content.filter((part) => part.type === "image_url");
    assert.equal(images.length, 2);
    assert.ok(images.every((part) => part.image_url?.url?.startsWith("data:image/jpeg;base64,")));
    assert.ok(!content.some((part) => part.type === "input_file"));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ detectedStudentName: "", detectedClassName: "", identityConfidence: 0, summary: "آزمون اتصال", strengths: [], improvements: [], overallConfidence: 0.9, questions: [], flags: [] }) } }] });
  }) as typeof fetch;
  try {
    const converted = await prepareProviderFiles([await makePdf(2)], "zai");
    await callProvider({ provider: "zai", model: "glm-5.3-flash", apiKey: "test-zai-key", prompt: "prompt", files: converted });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invalid PDF content fails clearly before any model call", async () => {
  await assert.rejects(
    renderPdfToVisionFiles({ name: "broken.pdf", type: "application/pdf", data: Buffer.from("this is not a pdf").toString("base64") }, 30),
    (error: unknown) => error instanceof ProviderError && error.status === 400 && /ساختار معتبر PDF/.test(error.message),
  );
});

test("malformed PDF parser failures are reported instead of disguised as empty scans", async () => {
  const file = { name: "broken.pdf", type: "application/pdf", data: Buffer.from("%PDF-1.7\nnot a valid document").toString("base64") };
  await assert.rejects(
    readPdfTextPages(file),
    (error: unknown) => error instanceof PdfTextReadError && error.fileName === file.name && /استخراج متن/.test(error.message),
  );
});

/**
 * The render target is the operator's main lever on whether fractions and handwriting
 * are read or guessed at. Keep the default at print-like 300 DPI with high JPEG fidelity,
 * allow a measured override, and treat empty settings as "use the default" rather than zero.
 */
test("PDF render settings default to 300 DPI, 3600 px and quality 94, with safe overrides", async () => {
  const { pageRenderSettings } = await import("../lib/server/pdf-vision");
  const saved = {
    px: process.env.NOMREH_PAGE_MAX_PX,
    dpi: process.env.NOMREH_PAGE_RENDER_DPI,
    quality: process.env.NOMREH_PAGE_JPEG_QUALITY,
  };
  try {
    delete process.env.NOMREH_PAGE_MAX_PX;
    delete process.env.NOMREH_PAGE_RENDER_DPI;
    delete process.env.NOMREH_PAGE_JPEG_QUALITY;
    assert.equal(pageRenderSettings().targetDpi, 300);
    assert.equal(pageRenderSettings().maxPx, 3600);
    assert.equal(pageRenderSettings().jpegQuality, 94);

    process.env.NOMREH_PAGE_MAX_PX = "";
    process.env.NOMREH_PAGE_RENDER_DPI = "";
    assert.equal(pageRenderSettings().maxPx, 3600, "an empty edge setting must not collapse to the floor");
    assert.equal(pageRenderSettings().targetDpi, 300, "an empty DPI setting must not collapse to 72 DPI");

    process.env.NOMREH_PAGE_MAX_PX = "3200";
    process.env.NOMREH_PAGE_RENDER_DPI = "150";
    process.env.NOMREH_PAGE_JPEG_QUALITY = "90";
    assert.deepEqual(
      { targetDpi: pageRenderSettings().targetDpi, maxPx: pageRenderSettings().maxPx, jpegQuality: pageRenderSettings().jpegQuality },
      { targetDpi: 150, maxPx: 3200, jpegQuality: 90 },
    );

    process.env.NOMREH_PAGE_MAX_PX = "99999";
    process.env.NOMREH_PAGE_RENDER_DPI = "99999";
    assert.equal(pageRenderSettings().maxPx, 4000, "the edge ceiling still protects memory");
    assert.equal(pageRenderSettings().targetDpi, 450, "the DPI ceiling still protects memory");
  } finally {
    if (saved.px === undefined) delete process.env.NOMREH_PAGE_MAX_PX; else process.env.NOMREH_PAGE_MAX_PX = saved.px;
    if (saved.dpi === undefined) delete process.env.NOMREH_PAGE_RENDER_DPI; else process.env.NOMREH_PAGE_RENDER_DPI = saved.dpi;
    if (saved.quality === undefined) delete process.env.NOMREH_PAGE_JPEG_QUALITY; else process.env.NOMREH_PAGE_JPEG_QUALITY = saved.quality;
  }
});

test("PDF raster dimensions stay inside the configured edge and pixel safety caps", async () => {
  const saved = {
    px: process.env.NOMREH_PAGE_MAX_PX,
    dpi: process.env.NOMREH_PAGE_RENDER_DPI,
    quality: process.env.NOMREH_PAGE_JPEG_QUALITY,
  };
  try {
    process.env.NOMREH_PAGE_MAX_PX = "3600";
    process.env.NOMREH_PAGE_RENDER_DPI = "300";
    process.env.NOMREH_PAGE_JPEG_QUALITY = "94";
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    document.addPage([1240, 1754]).drawText("PDF edge-cap proof", { x: 80, y: 1600, size: 24, font });
    const file = { name: "edge-cap.pdf", type: "application/pdf", data: Buffer.from(await document.save()).toString("base64") };
    for (const renderEngine of ["auto", "pdfium"] as const) {
      const [rendered] = await renderPdfToVisionFiles(file, 1, undefined, { renderEngine });
      assert.ok(rendered);
      const image = await loadImage(Buffer.from(rendered.data, "base64"));
      assert.ok(image.width <= 3600 && image.height <= 3600, `${renderEngine} rendered ${image.width}x${image.height} beyond the 3600-pixel edge cap`);
      assert.ok(image.width * image.height <= 20_000_000, `${renderEngine} rendered ${image.width * image.height} pixels beyond the 20 MP cap`);
    }
  } finally {
    if (saved.px === undefined) delete process.env.NOMREH_PAGE_MAX_PX; else process.env.NOMREH_PAGE_MAX_PX = saved.px;
    if (saved.dpi === undefined) delete process.env.NOMREH_PAGE_RENDER_DPI; else process.env.NOMREH_PAGE_RENDER_DPI = saved.dpi;
    if (saved.quality === undefined) delete process.env.NOMREH_PAGE_JPEG_QUALITY; else process.env.NOMREH_PAGE_JPEG_QUALITY = saved.quality;
  }
});

test("the default PDF raster actually carries 300-DPI-class letter-page detail", async () => {
  const saved = {
    px: process.env.NOMREH_PAGE_MAX_PX,
    dpi: process.env.NOMREH_PAGE_RENDER_DPI,
    quality: process.env.NOMREH_PAGE_JPEG_QUALITY,
  };
  try {
    delete process.env.NOMREH_PAGE_MAX_PX;
    delete process.env.NOMREH_PAGE_RENDER_DPI;
    delete process.env.NOMREH_PAGE_JPEG_QUALITY;
    const [rendered] = await renderPdfToVisionFiles(await makePdf(1), 1);
    assert.ok(rendered);
    const image = await loadImage(Buffer.from(rendered.data, "base64"));
    assert.ok(image.width >= 2500, `letter-width output was only ${image.width}px`);
    assert.ok(image.height >= 3200, `letter-height output was only ${image.height}px`);
  } finally {
    if (saved.px === undefined) delete process.env.NOMREH_PAGE_MAX_PX; else process.env.NOMREH_PAGE_MAX_PX = saved.px;
    if (saved.dpi === undefined) delete process.env.NOMREH_PAGE_RENDER_DPI; else process.env.NOMREH_PAGE_RENDER_DPI = saved.dpi;
    if (saved.quality === undefined) delete process.env.NOMREH_PAGE_JPEG_QUALITY; else process.env.NOMREH_PAGE_JPEG_QUALITY = saved.quality;
  }
});
