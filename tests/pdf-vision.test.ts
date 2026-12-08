import assert from "node:assert/strict";
import test from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { preparePageImages, prepareProviderFiles, renderPdfToVisionFiles } from "../lib/server/pdf-vision";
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
  const output = await renderPdfToVisionFiles(await makePdf(5), 30, [2, 4]);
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

test("page count and total vision-file limits stop oversized PDF jobs", async () => {
  const tooManyPages = await makePdf(21);
  await assert.rejects(renderPdfToVisionFiles(tooManyPages, 30), (error: unknown) => error instanceof ProviderError && error.status === 413);
  const twoPages = await makePdf(2);
  await assert.rejects(renderPdfToVisionFiles(twoPages, 1), (error: unknown) => error instanceof ProviderError && error.status === 413);
});

/**
 * The render size is the operator's main lever on whether fractions and handwriting
 * are read or guessed at, so it must obey three rules: default to the detailed size,
 * let an explicit setting override it, and treat an empty setting as "use the default"
 * rather than as zero.
 */
test("page render size defaults to 3000 px and honours an explicit or empty setting", async () => {
  const { pageRenderSettings } = await import("../lib/server/pdf-vision");
  const saved = { px: process.env.NOMREH_PAGE_MAX_PX, quality: process.env.NOMREH_PAGE_JPEG_QUALITY };
  try {
    delete process.env.NOMREH_PAGE_MAX_PX;
    delete process.env.NOMREH_PAGE_JPEG_QUALITY;
    assert.equal(pageRenderSettings().maxPx, 3000);
    assert.equal(pageRenderSettings().jpegQuality, 88);

    process.env.NOMREH_PAGE_MAX_PX = "";
    assert.equal(pageRenderSettings().maxPx, 3000, "an empty value must not collapse to the floor");

    process.env.NOMREH_PAGE_MAX_PX = "3600";
    assert.equal(pageRenderSettings().maxPx, 3600);

    process.env.NOMREH_PAGE_MAX_PX = "99999";
    assert.equal(pageRenderSettings().maxPx, 4000, "the ceiling still protects memory");
  } finally {
    if (saved.px === undefined) delete process.env.NOMREH_PAGE_MAX_PX; else process.env.NOMREH_PAGE_MAX_PX = saved.px;
    if (saved.quality === undefined) delete process.env.NOMREH_PAGE_JPEG_QUALITY; else process.env.NOMREH_PAGE_JPEG_QUALITY = saved.quality;
  }
});
