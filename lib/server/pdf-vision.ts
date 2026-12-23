import path from "path";
import type { PdfDocument as ClawPdfDocument, PdfEngine as ClawPdfEngine, PdfPage as ClawPdfPage } from "clawpdf";
import type { GradeApiRequest, ProviderId } from "../types";
import { planImageParts } from "./image-parts";
import { detectLineBoxes, planLineParts } from "./line-parts";
import { ProviderError } from "./providers";
import { providerNeedsPdfRaster } from "./provider-traits";

/*
 * No application-level page-count ceiling is enforced. All PDF pages are processed in order.
 * Per-request provider limits, the 100 MB upload limit, server memory and the shared outbound
 * safety window still apply; when one prevents completion, the job fails explicitly rather than
 * returning a partial read or grade.
 */

/**
 * Render vector pages at a print-like 300 DPI, then preserve them up to a 3600 px edge and
 * 20 MP. The old fixed 2x PDF-point scale produced only about 144 DPI on an A4 page, so a thin
 * fraction bar or a small Persian dot could be lost before the image reached the model. The
 * dimension and pixel ceilings remain in place because resolution above them costs memory without
 * increasing detail the provider can safely receive.
 *
 * The default JPEG quality is raised as well: 94 keeps fine strokes crisp without the large payload
 * jump of lossless PNG for full-page scans. The original PDF remains untouched in storage.
 */
const DEFAULT_PAGE_MAX_PX = 3600;
const PAGE_MAX_PX_FLOOR = 1200;
const PAGE_MAX_PX_CEILING = 4000;
const MAX_PAGE_PIXELS = 20_000_000;
const DEFAULT_RENDER_DPI = 300;
const DEFAULT_JPEG_QUALITY = 94;

/**
 * Reads a numeric setting, treating "not set" and "set to nothing" as the same thing.
 *
 * `Number("")` is 0, not NaN, so `Number(process.env.X || "")` quietly turned an
 * empty variable into the minimum value instead of the default. Keep empty settings
 * equivalent to "use the high-detail default" for both the target DPI and page edge.
 */
function numberSetting(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function pageMaxPx(): number {
  return numberSetting(process.env.NOMREH_PAGE_MAX_PX, DEFAULT_PAGE_MAX_PX, PAGE_MAX_PX_FLOOR, PAGE_MAX_PX_CEILING);
}

function pageRenderDpi(): number {
  return numberSetting(process.env.NOMREH_PAGE_RENDER_DPI, DEFAULT_RENDER_DPI, 72, 450);
}

/**
 * The render settings in one place, so the diagnostics panel reports the actual target DPI,
 * dimension ceiling and JPEG quality used by the request path. The byte estimate scales from the
 * measured 3000 px / quality-88 baseline and intentionally errs high for dense pages.
 */
export function pageRenderSettings(): { targetDpi: number; maxPx: number; jpegQuality: number; estimatedPageBytes: number } {
  const maxPx = pageMaxPx();
  const quality = jpegQuality();
  const targetDpi = pageRenderDpi();
  const baselineKb = 147;
  const qualityFactor = Math.max(0.7, Math.min(1.3, quality / 88));
  return {
    targetDpi,
    maxPx,
    jpegQuality: quality,
    estimatedPageBytes: Math.round(baselineKb * 1024 * (maxPx / 3000) ** 2 * qualityFactor),
  };
}

function jpegQuality(): number {
  return numberSetting(process.env.NOMREH_PAGE_JPEG_QUALITY, DEFAULT_JPEG_QUALITY, 60, 95);
}

type VisionFile = GradeApiRequest["files"][number];

/*
 * Keep one PDFium WebAssembly runtime for the server process and reuse it across PDFs. ClawPDF's
 * upstream API explicitly supports this server pattern; reinitializing PDFium for every upload
 * needlessly recompiles/reloads the same WASM module. Documents are still closed after every file.
 */
let sharedPdfiumEngine: Promise<ClawPdfEngine> | undefined;

function getPdfiumEngine(): Promise<ClawPdfEngine> {
  if (!sharedPdfiumEngine) {
    let nextEngine: Promise<ClawPdfEngine>;
    nextEngine = import("clawpdf")
      .then(({ createEngine }) => createEngine({ maxRenderPixels: MAX_PAGE_PIXELS }))
      .catch((error: unknown) => {
        if (sharedPdfiumEngine === nextEngine) sharedPdfiumEngine = undefined;
        throw error;
      });
    sharedPdfiumEngine = nextEngine;
  }
  return sharedPdfiumEngine;
}

/**
 * Fit PDFium's ceil-rounded output to the same hard limits as the existing image path before it
 * allocates a bitmap. A binary search handles the occasional floating-point edge that would
 * otherwise produce a 3601px side or one pixel above the 20MP budget.
 */
function boundedPdfiumScale(pageWidth: number, pageHeight: number): number {
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth <= 0 || pageHeight <= 0) return 0;
  const maxPx = pageMaxPx();
  const maxScale = Math.min(
    pageRenderDpi() / 72,
    maxPx / pageWidth,
    maxPx / pageHeight,
    Math.sqrt(MAX_PAGE_PIXELS / (pageWidth * pageHeight)),
  );
  if (!Number.isFinite(maxScale) || maxScale <= 0) return 0;

  let best = 0;
  let low = 0;
  let high = maxScale;
  for (let i = 0; i < 32; i += 1) {
    const scale = (low + high) / 2;
    const width = Math.max(1, Math.ceil(pageWidth * scale));
    const height = Math.max(1, Math.ceil(pageHeight * scale));
    if (width <= maxPx && height <= maxPx && width * height <= MAX_PAGE_PIXELS) {
      best = scale;
      low = scale;
    } else {
      high = scale;
    }
  }
  return best;
}

/**
 * PDFium returns an RGBA bitmap; this keeps the established JPEG transport and quality settings.
 * Wrap the existing buffer rather than copying it into a second ImageData allocation.
 */
function encodePdfiumPage(
  canvasModule: typeof import("@napi-rs/canvas"),
  page: ClawPdfPage,
  scale: number,
): Buffer {
  const rendered = page.render({ scale, forms: true });
  const pixels = rendered.width * rendered.height;
  if (
    !Number.isSafeInteger(pixels)
    || pixels <= 0
    || pixels > MAX_PAGE_PIXELS
    || rendered.width > pageMaxPx()
    || rendered.height > pageMaxPx()
    || rendered.rgba.byteLength !== pixels * 4
  ) {
    throw new Error(`PDFium returned an invalid or over-budget ${rendered.width}x${rendered.height} RGBA page`);
  }

  const canvas = canvasModule.createCanvas(rendered.width, rendered.height);
  try {
    const context = canvas.getContext("2d");
    const rgba = new Uint8ClampedArray(rendered.rgba.buffer, rendered.rgba.byteOffset, rendered.rgba.byteLength);
    context.putImageData(new canvasModule.ImageData(rgba, rendered.width, rendered.height), 0, 0);
    return canvas.toBuffer("image/jpeg", jpegQuality());
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

type PdfJsPage = {
  getViewport: (options: { scale: number }) => { width: number; height: number };
  render: (options: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => { promise: Promise<void> };
  cleanup: () => void;
};

type PdfJsDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfJsPage>;
};

type PageCountReporter = (pageCount: number) => void;

function selectPdfPages(pageCount: number, fileName: string, onlyPage?: number | number[]): number[] | undefined {
  const selected = Array.isArray(onlyPage) ? [...new Set(onlyPage)].sort((a, b) => a - b) : undefined;
  if (selected && selected.some((page) => !Number.isInteger(page) || page < 1 || page > pageCount)) {
    throw new ProviderError(`صفحهٔ درخواست‌شده در PDF «${fileName}» وجود ندارد.`, 400);
  }
  if (typeof onlyPage === "number" && (!Number.isInteger(onlyPage) || onlyPage < 1 || onlyPage > pageCount)) {
    throw new ProviderError(`صفحهٔ درخواست‌شده در PDF «${fileName}» وجود ندارد.`, 400);
  }
  return selected ?? (typeof onlyPage === "number" ? [onlyPage] : undefined);
}

async function renderPdfWithPdfJs(
  file: VisionFile,
  data: Buffer,
  canvasModule: typeof import("@napi-rs/canvas"),
  onlyPage: number | number[] | undefined,
  reportPageCount: PageCountReporter,
): Promise<VisionFile[]> {
  let loadingTask: {
    promise: Promise<PdfJsDocument>;
    destroy: () => Promise<void>;
  } | undefined;
  try {
    for (const [name, value] of [["DOMMatrix", canvasModule.DOMMatrix], ["ImageData", canvasModule.ImageData], ["Path2D", canvasModule.Path2D]] as const) {
      if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value, configurable: true });
    }
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjsRoot = path.join(process.cwd(), "node_modules", "pdfjs-dist");
    // PDF.js requires a forward-slash URL delimiter even on Windows.
    const assetDirectory = (name: string) => `${path.join(pdfjsRoot, name).split(path.sep).join("/")}/`;
    loadingTask = getDocument({
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      /*
       * Keep the parser's resources explicit. In the standalone server and the Windows SEA, a
       * dependency's package-relative defaults are not guaranteed to be copied by the bundler.
       * The text reader uses the same Unicode CMaps and standard-font assets.
       */
      useSystemFonts: false,
      cMapUrl: assetDirectory("cmaps"),
      cMapPacked: true,
      standardFontDataUrl: assetDirectory("standard_fonts"),
      wasmUrl: assetDirectory("wasm"),
      verbosity: 0,
    }) as unknown as NonNullable<typeof loadingTask>;
    const document = await loadingTask.promise;
    reportPageCount(document.numPages);
    const pageNumbers = selectPdfPages(document.numPages, file.name, onlyPage);
    if (pageNumbers && !pageNumbers.length) return [];
    const baseName = file.name.replace(/\.pdf$/i, "").slice(0, 220) || "برگه";
    const output: VisionFile[] = [];
    const pageCount = pageNumbers?.length ?? document.numPages;
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      const pageNumber = pageNumbers ? pageNumbers[pageIndex]! : pageIndex + 1;
      const page = await document.getPage(pageNumber);
      const baseViewport = page.getViewport({ scale: 1 });
      const maxPx = pageMaxPx();
      const dimensionScale = Math.min(maxPx / baseViewport.width, maxPx / baseViewport.height);
      const pixelScale = Math.sqrt(MAX_PAGE_PIXELS / (baseViewport.width * baseViewport.height));
      const scale = Math.min(pageRenderDpi() / 72, dimensionScale, pixelScale);
      if (!Number.isFinite(scale) || scale < 0.25) {
        throw new ProviderError(`ابعاد صفحهٔ ${pageNumber} PDF «${file.name}» برای پردازش امن نامعتبر است.`, 400);
      }
      const viewport = page.getViewport({ scale });
      // Ceil normally preserves the last antialiased edge; clamp floating-point edge cases before allocation.
      let canvasWidth = Math.max(1, Math.min(maxPx, Math.ceil(viewport.width)));
      let canvasHeight = Math.max(1, Math.min(maxPx, Math.ceil(viewport.height)));
      if (canvasWidth * canvasHeight > MAX_PAGE_PIXELS) {
        const correction = Math.sqrt(MAX_PAGE_PIXELS / (canvasWidth * canvasHeight));
        canvasWidth = Math.max(1, Math.floor(canvasWidth * correction));
        canvasHeight = Math.max(1, Math.floor(canvasHeight * correction));
        while (canvasWidth * canvasHeight > MAX_PAGE_PIXELS) {
          if (canvasWidth >= canvasHeight) canvasWidth -= 1;
          else canvasHeight -= 1;
        }
      }
      const canvas = canvasModule.createCanvas(canvasWidth, canvasHeight);
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      try {
        await page.render({ canvasContext: context as unknown as CanvasRenderingContext2D, viewport }).promise;
        const jpeg = canvas.toBuffer("image/jpeg", jpegQuality());
        output.push({ name: `${baseName} — صفحه ${pageNumber}.jpg`, type: "image/jpeg", data: jpeg.toString("base64") });
      } finally {
        page.cleanup();
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    return output;
  } finally {
    if (loadingTask) await loadingTask.destroy().catch(() => undefined);
  }
}

async function renderPdfWithPdfium(
  file: VisionFile,
  data: Buffer,
  canvasModule: typeof import("@napi-rs/canvas"),
  onlyPage: number | number[] | undefined,
  reportPageCount: PageCountReporter,
): Promise<VisionFile[]> {
  let document: ClawPdfDocument | undefined;
  try {
    const engine = await getPdfiumEngine();
    document = await engine.open(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    reportPageCount(document.pageCount);
    const pageNumbers = selectPdfPages(document.pageCount, file.name, onlyPage);
    if (pageNumbers && !pageNumbers.length) return [];
    const baseName = file.name.replace(/\.pdf$/i, "").slice(0, 220) || "برگه";
    const output: VisionFile[] = [];
    const pageCount = pageNumbers?.length ?? document.pageCount;
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      const pageNumber = pageNumbers ? pageNumbers[pageIndex]! : pageIndex + 1;
      const page = document.page(pageNumber);
      const scale = boundedPdfiumScale(page.width, page.height);
      if (!Number.isFinite(scale) || scale < 0.25) {
        throw new ProviderError(`ابعاد صفحهٔ ${pageNumber} PDF «${file.name}» برای پردازش امن نامعتبر است.`, 400);
      }
      const jpeg = encodePdfiumPage(canvasModule, page, scale);
      output.push({ name: `${baseName} — صفحه ${pageNumber}.jpg`, type: "image/jpeg", data: jpeg.toString("base64") });
    }
    return output;
  } finally {
    try { document?.destroy(); } catch { /* cleanup must not hide the original parse/render failure */ }
  }
}

function pdfRenderFailure(error: unknown, fileName: string): ProviderError {
  if (error instanceof ProviderError) return error;
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (/Array buffer allocation failed|out of memory|ENOMEM|Cannot allocate|allocation failed|memory access out of bounds/i.test(detail)) {
    return new ProviderError(`حافظهٔ سرور برای تبدیل PDF «${fileName}» به تصویر کافی نبود. فایل خراب نیست؛ چند لحظه بعد دوباره تلاش کنید یا فایل را به دسته‌های کوچک‌تر تقسیم کنید.`, 503);
  }
  if (/Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ENOENT|pdfium(?:\.esm)?\.wasm|WebAssembly\.CompileError/i.test(detail)) {
    return new ProviderError(`تبدیل PDF روی این سرور کامل نصب نشده است (موتور PDFium/WASM یا دارایی‌های متن ناقص‌اند). این مشکل فایل شما نیست؛ به مدیر سامانه اطلاع دهید.`, 500);
  }
  return new ProviderError(`تبدیل PDF «${fileName}» به تصویر انجام نشد. فایل رمزدار، خراب یا غیراستاندارد است؛ نسخهٔ سالم و بدون رمز را دوباره بارگذاری کنید.`, 400);
}

/**
 * Render every requested PDF page locally and preserve its original order. PDF.js remains the hot
 * path because local benchmarks show it is faster for ordinary vectors and image-only scans; the
 * pinned ClawPDF/PDFium engine is a real fallback for pages PDF.js cannot render and is exercised
 * directly by regression tests. A WASM fallback must not turn a missing PDF.js asset into "corrupt PDF".
 */
export async function renderPdfToVisionFiles(
  file: VisionFile,
  /** Kept for source compatibility; PDF page counts are no longer capped. */
  _availableSlots = Number.POSITIVE_INFINITY,
  onlyPage?: number | number[],
  options: { onPdfPageCount?: (pageCount: number) => void; renderEngine?: "auto" | "pdfium" } = {},
): Promise<VisionFile[]> {
  if (file.type !== "application/pdf") return [file];
  const data = Buffer.from(file.data, "base64");
  if (data.length < 10 || !data.subarray(0, 5).toString("ascii").startsWith("%PDF-")) {
    throw new ProviderError(`فایل «${file.name}» با وجود پسوند PDF، ساختار معتبر PDF ندارد.`, 400);
  }

  let pageCountReported = false;
  let pageCountCallbackFailed = false;
  const reportPageCount: PageCountReporter = (pageCount) => {
    if (pageCountReported) return;
    pageCountReported = true;
    try {
      options.onPdfPageCount?.(pageCount);
    } catch (error) {
      pageCountCallbackFailed = true;
      throw error;
    }
  };

  try {
    const canvasModule = await import("@napi-rs/canvas");
    const forcePdfium = options.renderEngine === "pdfium" || process.env.NOMREH_PDF_RENDER_ENGINE?.trim().toLowerCase() === "pdfium";
    if (!forcePdfium) {
      try {
        return await renderPdfWithPdfJs(file, data, canvasModule, onlyPage, reportPageCount);
      } catch (error) {
        if (error instanceof ProviderError || pageCountCallbackFailed) throw error;
        if (/Array buffer allocation failed|out of memory|ENOMEM|Cannot allocate|allocation failed|memory access out of bounds/i.test(String(error))) {
          throw pdfRenderFailure(error, file.name);
        }
        // PDFium receives a fresh decode: PDF.js may transfer its input buffer to the worker.
        return await renderPdfWithPdfium(file, Buffer.from(file.data, "base64"), canvasModule, onlyPage, reportPageCount);
      }
    }
    return await renderPdfWithPdfium(file, data, canvasModule, onlyPage, reportPageCount);
  } catch (error) {
    throw pdfRenderFailure(error, file.name);
  }
}
/**
 * Cuts a large photo into overlapping bands before it is sent.
 *
 * A phone picture is 9 megapixels; the model's image budget is under one. Sending the
 * photo whole does not fail — it silently shrinks the handwriting until the model is
 * guessing. Splitting it keeps each band near the detail ceiling, and because the API
 * bills per token of image rather than per request, the cost is a few thousand tokens,
 * not a second page.
 *
 * Only images are touched, and only images that are genuinely oversized: a screenshot
 * or a scan that already fits the budget passes through untouched.
 */
/**
 * Makes a phone photo of a page easier to read before anyone tries to read it.
 *
 * The operator's notebook photo has three problems that cost accuracy before the model
 * is even involved: the paper is blue-tinted, the ink is a similar dark blue, and the
 * lighting darkens one side. Turned to grey and stretched, the same photo reads plainly
 * where it was guesswork — the strokes separate from the paper instead of blending into
 * it.
 *
 * The original path stays narrow: a blue-cast page is recognised by ink being *less red*
 * than its paper. A second detector below handles underexposed neutral/warm pages without
 * changing clean scans or saturated forms. Both paths preserve the source dimensions.
 */
export function looksLikeInkOnPaper(samples: { red: number; green: number; blue: number }[]): boolean {
  if (samples.length < 100) return false;
  let bluishInk = 0;
  let paperish = 0;
  for (const sample of samples) {
    const paperLevel = Math.max(sample.green, sample.blue);
    if (paperLevel - sample.red > 35) bluishInk += 1;
    if (paperLevel > 190) paperish += 1;
  }
  // Enough light paper to be a page, and enough blue-dark ink to be handwriting on it.
  return paperish / samples.length > 0.35 && bluishInk / samples.length > 0.01;
}

/**
 * A second, deliberately conservative page signature for dim neutral or warm-lit photos.
 *
 * The blue-cast detector above does not match a common phone photo: black or blue pen on
 * yellow-grey paper, where the page is underexposed but the ink is still darker than it. Use
 * a luminance histogram rather than an absolute "white paper" cutoff, and require both a
 * majority of neutral paper and a visible dark-ink tail. Bright scans are left alone.
 */
export function looksLikeLowLightPaper(samples: { red: number; green: number; blue: number }[]): boolean {
  if (samples.length < 100) return false;
  const histogram = new Uint32Array(256);
  let paper = 0;
  let neutralPaper = 0;
  let ink = 0;
  for (const sample of samples) {
    const luminance = Math.max(0, Math.min(255, Math.round(0.299 * sample.red + 0.587 * sample.green + 0.114 * sample.blue)));
    histogram[luminance] += 1;
    if (luminance >= 140) {
      paper += 1;
      if (Math.max(sample.red, sample.green, sample.blue) - Math.min(sample.red, sample.green, sample.blue) <= 38) neutralPaper += 1;
    }
    if (luminance <= 110) ink += 1;
  }
  const percentile = (fraction: number) => {
    const target = Math.floor((samples.length - 1) * fraction);
    let count = 0;
    for (let level = 0; level < histogram.length; level += 1) {
      count += histogram[level];
      if (count > target) return level;
    }
    return 255;
  };
  const paperLevel = percentile(0.85);
  const darkLevel = percentile(0.03);
  return paper / samples.length > 0.6
    && neutralPaper / samples.length > 0.5
    && ink / samples.length > 0.005
    && paperLevel >= 150
    && paperLevel < 230
    && paperLevel - darkLevel >= 50;
}

export async function enhancePhoto(file: VisionFile, options: { allowLowLight?: boolean } = {}): Promise<VisionFile> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  let canvasModule: typeof import("@napi-rs/canvas") | undefined;
  try {
    canvasModule = await import("@napi-rs/canvas");
    const buffer = Buffer.from(file.data, "base64");
    const image = await canvasModule.loadImage(buffer);
    const width = image.width;
    const height = image.height;
    // Classify a bounded thumbnail first. Most scans pass through untouched, so they should
    // not need a full-resolution RGBA buffer just to discover that they are already clear.
    const sampleScale = Math.min(1, 320 / Math.max(width, height));
    const sampleWidth = Math.max(1, Math.round(width * sampleScale));
    const sampleHeight = Math.max(1, Math.round(height * sampleScale));
    const sampleCanvas = canvasModule.createCanvas(sampleWidth, sampleHeight);
    const sampleContext = sampleCanvas.getContext("2d");
    sampleContext.drawImage(image, 0, 0, sampleWidth, sampleHeight);
    const { data: sampleData } = sampleContext.getImageData(0, 0, sampleWidth, sampleHeight);
    const samples: { red: number; green: number; blue: number }[] = [];
    for (let index = 0; index < sampleData.length; index += 4 * 17) {
      samples.push({ red: sampleData[index], green: sampleData[index + 1], blue: sampleData[index + 2] });
    }
    sampleCanvas.width = 1;
    sampleCanvas.height = 1;
    const blueCast = looksLikeInkOnPaper(samples);
    const lowLightPaper = options.allowLowLight !== false && !blueCast && looksLikeLowLightPaper(samples);
    if (!blueCast && !lowLightPaper) return file;

    const canvas = canvasModule.createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    const out = new canvasModule.ImageData(width, height);
    /**
     * Two bounded transformations, selected from the thumbnail above.
     *
     * Blue-cast pages keep the proven white-balance + soft S-curve: thresholding and a hard
     * ramp were rejected because they thinned the operator's pen strokes. A dim neutral page
     * instead gets only a 1.2× luminance contrast stretch around mid-grey. It preserves hue
     * (so colored marks stay colored), keeps every source pixel in place, and avoids a hard
     * threshold that could erase dots or faint pen strokes.
     */
    for (let index = 0; index < data.length; index += 4) {
      const red = data[index];
      const green = data[index + 1];
      const blue = data[index + 2];
      if (blueCast) {
        // The paper is the brightest thing in a blue-cast photo; normalising to it removes
        // the tint and uneven lighting without thresholding the ink.
        const paper = Math.max(green, blue, 220);
        const scale = 255 / paper;
        const balanced = 0.299 * Math.min(255, red * scale) + 0.587 * Math.min(255, green * scale) + 0.114 * Math.min(255, blue * scale);
        const value = Math.round(255 / (1 + Math.exp(-(balanced - 150) / 45)));
        out.data[index] = value;
        out.data[index + 1] = value;
        out.data[index + 2] = value;
      } else {
        const luminance = 0.299 * red + 0.587 * green + 0.114 * blue;
        const adjusted = Math.max(0, Math.min(255, (luminance - 128) * 1.2 + 128));
        const scale = luminance > 0 ? adjusted / luminance : 1;
        out.data[index] = Math.min(255, Math.round(red * scale));
        out.data[index + 1] = Math.min(255, Math.round(green * scale));
        out.data[index + 2] = Math.min(255, Math.round(blue * scale));
      }
      out.data[index + 3] = 255;
    }
    context.putImageData(out, 0, 0);
    const jpeg = canvas.toBuffer("image/jpeg", jpegQuality());
    canvas.width = 1;
    canvas.height = 1;
    return { name: file.name.replace(/\.(jpe?g|png|webp)$/i, "") + ".jpg", type: "image/jpeg", data: jpeg.toString("base64") };
  } catch {
    return file;
  }
}

/**
 * Which parts to send for one image: by whole lines when the page is handwriting, by equal
 * bands otherwise.
 *
 * The line splitter is only safe when it actually finds lines. A blank page, a page that
 * is one dark photograph, or a page whose rows are all ink would produce a single part (or
 * a nonsense one), so the band splitter — which cannot fail, it only loses detail — stays
 * as the fallback. Printed sheets keep their bands: their text is already crisp, and the
 * extra parts would cost tokens for nothing.
 */
function planPartsFor(
  canvasModule: typeof import("@napi-rs/canvas"),
  image: Awaited<ReturnType<typeof import("@napi-rs/canvas")["loadImage"]>>,
  width: number,
  height: number,
  options: { budgetPx?: number; maxParts?: number; linePartsMax?: number; maxLinesPerPart?: number },
): Array<{ y0: number; height: number; index: number; total: number; lines?: number }> {
  const bands = planImageParts(width, height, options);
  const partBudget = Math.max(1, options.linePartsMax ?? MAX_LINE_PARTS);
  // A one-part allowance is meaningful for long PDFs: preserve the page and skip the
  // full-resolution line-analysis allocation, which cannot improve an unsplit image.
  if (partBudget === 1) return bands;
  /*
   * A page that already fits the budget used to be returned untouched, on the reasoning that
   * bands only matter for large scans. The operator's three photographs killed that reasoning:
   * each is under 0.5 MP, so each was sent as one whole page — and one whole page downscaled to
   * the model's budget is the worst possible input for handwriting, because a 25 px line becomes
   * 8 px of ink. Line crops do not shrink the page; they upscale each line into the budget, and
   * the model then sees strokes instead of texture. So line detection runs for every image, and
   * the band splitter remains the fallback for pages where it cannot find lines.
   */
  try {
    const canvas = canvasModule.createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, width, height).data;
    const luminance = new Uint8Array(width * height);
    for (let index = 0, offset = 0; index < luminance.length; index += 1, offset += 4) {
      luminance[index] = Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
    }
    const lineBoxes = detectLineBoxes(luminance, width, height);
    // A handful of "lines" is more likely ruled paper or a torn edge than handwriting; below
    // this the band splitter has the better odds.
    if (lineBoxes.length < 4) return bands;
    /*
     * A line part holds a handful of lines, so a page of fifteen lines needs three or four parts.
     * The budget-only packer would merge them back into one image the moment the page fits, which
     * is exactly what happened on the 888×771 sheet: nine line boxes, one part, no benefit. The
     * cap therefore grows with the line count, and MAX_LINE_PARTS still bounds a booklet.
     */
    /*
     * Aim for four lines per part, and let that aim decide both bounds.
     *
     * Geometry alone will not do it: a 550×734 page fits under the model's budget in one image, so
     * a packer that stops only at the budget hands back the original photograph — which is what
     * happened on the printed worksheet (six line groups, one part, "sent as one photo"). Asking
     * for at least two parts, and about four lines each, makes the split independent of how small
     * the photograph happens to be.
     */
    const desiredParts = Math.min(Math.max(2, Math.ceil(lineBoxes.length / 4)), Math.max(2, partBudget));
    const maxLinesPerPart = Math.max(1, Math.ceil(lineBoxes.length / desiredParts));
    canvas.width = 1;
    canvas.height = 1;
    // Build each part to fit the model's own image budget, so the model does not have to
    // shrink it further. A part that arrives over budget is resized down by the API, and
    // that resize is exactly what made a 100 px handwritten line arrive 44 px tall.
    const lineParts = planLineParts(lineBoxes, { width, height }, { budgetPx: linePartBudgetPx(), maxParts: Math.max(options.maxParts ?? 0, desiredParts), maxLinesPerPart: options.maxLinesPerPart ?? maxLinesPerPart });
    return lineParts.length > 0 ? lineParts : bands;
  } catch {
    return bands;
  }
}

/**
 * The most detail the model keeps from a single image: about 0.84 MP at the "high" media
 * resolution Gemini 3 uses by default. A part built to this size is not resized on the way
 * in, so its pixels all reach the model.
 *
 * This is the number that decides how many parts a page needs. Six parts of this photo
 * carry 6 x 0.84 = 5 MP of a 9 MP page: two fifths of the sheet is thrown away no matter
 * how the cuts are placed. Eleven parts carry all of it, and each handwritten line then
 * arrives at its captured resolution instead of half of it.
 */
const MODEL_IMAGE_BUDGET_PX = 840_000;

/**
 * How much a single part may hold. Overridable because the budget belongs to the model:
 * Gemini 3's ultra_high level is twice this, and a 2.5 model tiles images instead of
 * applying one flat budget. Raising it here is only honest when the matching
 * NOMREH_GEMINI_MEDIA_RESOLUTION is set too.
 */
function linePartBudgetPx(): number {
  const level = String(process.env.NOMREH_GEMINI_MEDIA_RESOLUTION || "high").trim().toLowerCase();
  const base = level === "ultra_high" ? MODEL_IMAGE_BUDGET_PX * 2 : level === "medium" ? MODEL_IMAGE_BUDGET_PX / 2 : level === "low" ? MODEL_IMAGE_BUDGET_PX / 4 : MODEL_IMAGE_BUDGET_PX;
  const explicit = Number(process.env.NOMREH_IMAGE_PART_BUDGET_PX || "");
  return Number.isFinite(explicit) && explicit > 100_000 ? Math.min(3_000_000, Math.round(explicit)) : base;
}

/**
 * ## What the three pictures in the repository actually showed
 *
 * The operator put three real pages in `main` and asked which mode reads them. They were run
 * through `detectLineBoxes` and `planPartsFor` here:
 *
 *   - the printed worksheet (550×734): 12.9:1 and 7.8:1 at 2×, 18 line boxes, and the crops were
 *     legible — dots intact, digit shapes preserved. Line mode works on this class of page.
 *   - the ruled exam sheet (540×720): 3.7:1, 6.8:1 — it is a photo, so a quarter of it is desk
 *     and shadow before any text is considered. Crops came out clean but small.
 *   - the ruled sheet with faint pencil answers: 2.4:1 at 1×, 4.8:1 at 2×. At 1× the model would
 *     receive about a quarter of the pixel detail of the printed sheet, which is why a reading of
 *     this page cannot be trusted no matter which model is chosen.
 *
 * Line crops are the right unit for all three, but they do not create pixels that were never
 * captured: the resolution of the photograph is the ceiling, and it is the first thing to check
 * before blaming the model.
 *
 * Line parts are small but they are not free: each one is an image the model tokenises.
 * A page of this phone photo needs eleven of them; the cap keeps a scanned sixty-question
 * booklet from turning one import into sixty images.
 */
const MAX_LINE_PARTS = 24;

export async function splitLargeImages(files: VisionFile[], budgetPx?: number, maxParts = 6, linePartsMax = MAX_LINE_PARTS): Promise<VisionFile[]> {
  const output: VisionFile[] = [];
  for (const file of files) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      output.push(file);
      continue;
    }
    const buffer = Buffer.from(file.data, "base64");
    let width = 0;
    let height = 0;
    let canvasModule: typeof import("@napi-rs/canvas") | undefined;
    try {
      canvasModule = await import("@napi-rs/canvas");
      const image = await canvasModule.loadImage(buffer);
      width = image.width;
      height = image.height;
      const baseName = file.name.replace(/\.(jpe?g|png|webp)$/i, "").slice(0, 200) || "برگه";
      /*
       * A line part holds a handful of lines, so a page of fifteen lines needs three or four parts
       * — more than the six-band default allows in some cases and far fewer than 24. The cap for
       * line parts therefore has to be at least as large as the line count can demand, or the
       * packer merges groups back together until the whole page fits in one image again (which is
       * exactly what happened on the 888×771 sheet: 9 line boxes, 1 part, no benefit).
       */
      const parts = planPartsFor(canvasModule, image, width, height, { budgetPx, maxParts, linePartsMax });
      if (parts.length === 1) {
        output.push(file);
        continue;
      }
      for (const part of parts) {
        // Upscaling a line part to the model's full image budget is not padding: the model
        // resamples every image to that budget anyway, so sending a smaller part just means
        // the resample has fewer source pixels. Sending it already at budget size means the
        // strokes arrive with the detail they were captured with.
        const lines = part.lines ?? 0;
        const fit = Math.sqrt(linePartBudgetPx() / (width * part.height));
        const grow = lines > 0 ? Math.min(2, Math.max(0.75, fit)) : 1;
        const outWidth = Math.max(1, Math.round(width * grow));
        const outHeight = Math.max(1, Math.round(part.height * grow));
        const canvas = canvasModule.createCanvas(outWidth, outHeight);
        const context = canvas.getContext("2d");
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, outWidth, outHeight);
        context.drawImage(image, 0, part.y0, width, part.height, 0, 0, outWidth, outHeight);
        const jpeg = canvas.toBuffer("image/jpeg", jpegQuality());
        output.push({
          name: `${baseName} — بخش ${part.index} از ${part.total}.jpg`,
          type: "image/jpeg",
          data: jpeg.toString("base64"),
        });
        canvas.width = 1;
        canvas.height = 1;
      }
    } catch {
      // A photo that cannot be decoded is passed through unchanged: failing the whole
      // import over an unusual image format would be worse than a lower-detail attempt.
      output.push(file);
    }
  }
  return output;
}

/**
 * Every page of one source, prepared the way the model should receive it.
 *
 * The importer used to take `[0]` of the converted list — the first page of the file and nothing
 * else. A seven-page paper reached the model as page 1; the six pages carrying the questions and the
 * whole marking key were dropped while the panel said the read had finished. That is not a bug about
 * PDFs, it is a bug about lists, and it is why this is a named function with a test instead of a
 * line inside a route.
 *
 * Order is preserved: page 1's parts, then page 2's. The manifest the prompt receives is built from
 * this array, so the page-to-source mapping the teacher sees stays true.
 */
export async function preparePageImages(
  file: VisionFile,
  options: {
    provider: ProviderId;
    onlyPages?: number[];
    maxParts: number;
    lineParts: number;
    maxTotalParts?: number;
    onPdfPageCount?: (pageCount: number) => void;
  },
): Promise<VisionFile[]> {
  const pages = await prepareProviderFiles([file], options.provider, {
    convertAllPdfs: true,
    onlyPages: options.onlyPages,
    onPdfPageCount: options.onPdfPageCount,
  });
  const output: VisionFile[] = [];
  let remainingPartBudget = options.maxTotalParts;
  for (const [index, page] of pages.entries()) {
    /*
     * The old budget was applied to every page separately: five pages with a 24-line-part
     * allowance each could turn into 43 attachments, then fail the route's 40-file check
     * before a job or provider request existed. Share the source budget across its pages.
     * Use a ceiling so the remainder is allocated early, while guaranteeing at least one
     * image for every page even when the document itself is larger than the crop budget.
     */
    const pagesLeft = pages.length - index;
    const pageBudget = remainingPartBudget === undefined
      ? undefined
      : Math.max(1, Math.ceil(remainingPartBudget / Math.max(1, pagesLeft)));
    const maxParts = pageBudget === undefined ? options.maxParts : Math.min(options.maxParts, pageBudget);
    const lineParts = pageBudget === undefined ? options.lineParts : Math.min(options.lineParts, pageBudget);
    // Keep crop geometry based on the unmodified page luminance so a tonal lift cannot change
    // the number of second-pass attachments. The first full-page pass gets the optional lift.
    const prepared = await enhancePhoto(page, { allowLowLight: false });
    const parts = await splitLargeImages([prepared], undefined, maxParts, lineParts);
    output.push(...parts);
    if (remainingPartBudget !== undefined) remainingPartBudget = Math.max(0, remainingPartBudget - parts.length);
  }
  return output;
}

export async function prepareProviderFiles(
  files: GradeApiRequest["files"],
  provider: ProviderId,
  options: {
    convertAllPdfs?: boolean;
    onlyPages?: number[];
    onPdfPageCount?: (pageCount: number) => void;
  } = {},
): Promise<GradeApiRequest["files"]> {
  const shouldConvertPdfs = options.convertAllPdfs || providerNeedsPdfRaster(provider);
  if (!shouldConvertPdfs || !files.some((file) => file.type === "application/pdf")) return files;
  const output: VisionFile[] = [];
  for (const file of files) {
    // `onlyPages` renders just those pages: the pages whose text was already read exactly are not
    // worth a single token of image, and on a seven-page paper that is four pages of the bill.
    const converted = await renderPdfToVisionFiles(file, Number.POSITIVE_INFINITY, options.onlyPages, {
      onPdfPageCount: options.onPdfPageCount,
    });
    output.push(...converted);
  }
  return output;
}
