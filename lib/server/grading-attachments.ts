import { enhancePhoto, preparePageImages, prepareProviderFiles } from "./pdf-vision";
import type { GradeApiRequest, ProviderId } from "../types";

/** Extract only generated labels, never a page number that came from the user's filename. */
function descriptorName(
  sourceIndex: number,
  original: GradeApiRequest["files"][number],
  prepared: GradeApiRequest["files"][number],
): string {
  let page = 0;
  let part = 0;
  let partCount = 0;
  const preparedName = prepared.name || "";

  if (original.type === "application/pdf") {
    const pageMatch = / — صفحه (\d+)(?: — بخش (\d+) از (\d+))?\.(?:jpe?g|png|webp)$/iu.exec(preparedName);
    if (pageMatch) {
      page = Number(pageMatch[1]);
      part = Number(pageMatch[2] || 0);
      partCount = Number(pageMatch[3] || 0);
    }
  }

  // Crops have a server-added suffix. A user's pre-existing filename is not treated as one.
  if (preparedName !== original.name) {
    const partMatch = / — بخش (\d+) از (\d+)\.(?:jpe?g|png|webp)$/iu.exec(preparedName);
    if (partMatch) {
      part = Number(partMatch[1]);
      partCount = Number(partMatch[2]);
    }
  }

  const extension = prepared.type === "application/pdf" ? "pdf" : prepared.type === "image/png" ? "png" : prepared.type === "image/webp" ? "webp" : "jpg";
  return `nomreh-source-${sourceIndex + 1}-page-${page}-part-${part}-of-${partCount}.${extension}`;
}

/**
 * Source file -> raster-page targets whose close-ups are useful for a second look. PDF pages are
 * numbered within the source PDF; `[1]` targets the sole image in an image upload without inventing
 * a PDF page number in the model-facing manifest. `null` means the source is relevant but its page
 * is unknown, so keep all its pages as full-page images rather than cropping every page.
 */
export type GradingSourcePageTargets = ReadonlyMap<number, number[] | null>;

/**
 * Pick the source pages named by uncertain answers. If the model did not give a dependable map,
 * fall back to every source: a narrow crop of the wrong page is worse than an honest extra check.
 */
export function gradingSourcePagesForEvidence(
  files: Array<{ type: string }>,
  evidence: Array<{ fileIndex?: number | null; page?: number | null }>,
): Map<number, number[] | null> {
  const targets = new Map<number, number[] | null>();
  const allSources = () => {
    targets.clear();
    files.forEach((_, index) => targets.set(index + 1, null));
  };
  if (!files.length || !evidence.length) {
    allSources();
    return targets;
  }

  const pdfIndexes = files.flatMap((file, index) => file.type === "application/pdf" ? [index + 1] : []);
  const add = (sourceFile: number, page: number | null) => {
    if (targets.get(sourceFile) === null && targets.has(sourceFile)) return;
    if (page === null) {
      targets.set(sourceFile, null);
      return;
    }
    const existing = targets.get(sourceFile) || [];
    targets.set(sourceFile, [...new Set([...existing, page])].sort((left, right) => left - right));
  };

  for (const item of evidence) {
    const page = Number.isInteger(item.page) && (item.page as number) > 0 ? item.page as number : null;
    const explicitSource = Number.isInteger(item.fileIndex) && (item.fileIndex as number) > 0
      ? item.fileIndex as number
      : null;

    if (explicitSource !== null) {
      if (explicitSource > files.length) {
        allSources();
        break;
      }
      // An image upload is one page even though the manifest deliberately has no PDF page number.
      add(explicitSource, files[explicitSource - 1].type === "application/pdf" ? page : 1);
      continue;
    }

    if (page === null) {
      allSources();
      break;
    }
    if (pdfIndexes.length === 1 && files.length === 1) {
      // A page-only result is unambiguous only when the sole source is that PDF.
      add(pdfIndexes[0], page);
    } else if (pdfIndexes.length === 0 && page <= files.length) {
      // Legacy image-only results used page as upload order before fileIndex existed; that source
      // image itself is the single raster page to crop, without putting a fake page number in evidence.
      add(page, 1);
    } else {
      allSources();
      break;
    }
  }

  if (!targets.size) allSources();
  return targets;
}

/**
 * Prepare original pages for the first read, or close-up crops for a targeted second look.
 *
 * `selectedSourcePages` is intentionally page-aware and retains the original upload index. That
 * lets a flagged answer get a close-up of its own PDF page rather than paying to crop the entire
 * booklet again. An unknown page is widened to full pages for the relevant sources, never guessed
 * or multiplied into one crop per page.
 */
export async function prepareGradingAttachments(
  files: GradeApiRequest["files"],
  provider: ProviderId,
  options: {
    precise: boolean;
    convertAllPdfs: boolean;
    selectedSourcePages?: GradingSourcePageTargets;
  },
): Promise<GradeApiRequest["files"]> {
  // Bound close-up parts across the sources being audited; preparePageImages still keeps at least
  // one image per selected PDF page, even when the booklet itself exceeds the crop budget.
  const maxDetailParts = 36;
  const selectedFiles = files.flatMap((file, index) => {
    const sourceFile = index + 1;
    if (options.selectedSourcePages && !options.selectedSourcePages.has(sourceFile)) return [];
    return [{ file, sourceIndex: index }];
  });
  const perSourceBudget = Math.max(1, Math.floor(maxDetailParts / Math.max(1, selectedFiles.length)));
  const output: GradeApiRequest["files"] = [];

  for (const { file: original, sourceIndex } of selectedFiles) {
    const selectedPages = options.selectedSourcePages?.get(sourceIndex + 1);
    const hasExactPages = options.precise && selectedPages !== null;
    const prepared = hasExactPages
      ? await preparePageImages(original, {
        provider,
        onlyPages: selectedPages ?? undefined,
        maxParts: Math.min(6, perSourceBudget),
        lineParts: Math.min(12, perSourceBudget),
        maxTotalParts: perSourceBudget,
      })
      : await prepareProviderFiles([original], provider, {
        convertAllPdfs: options.convertAllPdfs,
        onlyPages: selectedPages ?? undefined,
      });
    const ready = hasExactPages ? prepared : [];
    if (!hasExactPages) {
      // The normal first pass keeps one image per page, but can still lift a dim or blue-cast
      // photo locally. This does not add an attachment or a provider request.
      for (const part of prepared) ready.push(await enhancePhoto(part));
    }
    output.push(...ready.map((part) => ({
      ...part,
      name: descriptorName(sourceIndex, original, part),
    })));
  }

  return output;
}

export type GradingAttachmentSource = {
  sourceFile: number | null;
  page: number | null;
  part: number | null;
  partCount: number | null;
};

/** Parse the non-user-controlled metadata suffix generated by prepareGradingAttachments. */
export function gradingAttachmentSource(name: string): GradingAttachmentSource {
  const match = /^nomreh-source-(\d+)-page-(\d+)-part-(\d+)-of-(\d+)\.(?:pdf|jpe?g|png|webp)$/iu.exec(name);
  const numberOrNull = (value: string | undefined) => {
    const number = Number(value || 0);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  };
  return {
    sourceFile: numberOrNull(match?.[1]),
    page: numberOrNull(match?.[2]),
    part: numberOrNull(match?.[3]),
    partCount: numberOrNull(match?.[4]),
  };
}

/**
 * Tell the grader which uploaded source file and, when known, which PDF page each prepared
 * attachment represents. Some providers receive a direct PDF, so a page may legitimately remain
 * unknown. The manifest carries server-generated numbers only, never a user filename or any
 * instructions embedded in one.
 */
export function gradingAttachmentManifest(files: GradeApiRequest["files"]): string {
  const rows = files.map((file, index) => {
    const source = gradingAttachmentSource(file.name || "");
    const labels = [`پیوست ${index + 1}`];
    labels.push(source.sourceFile ? `فایل مبدأ ${source.sourceFile}` : "فایل مبدأ نامشخص");
    labels.push(source.page ? `صفحه ${source.page}` : "شمارهٔ صفحه نامشخص");
    if (source.part && source.partCount) labels.push(`برش ${source.part} از ${source.partCount}`);
    return labels.join("، ");
  });
  return `راهنمای پیوست‌های این تماس (شمارهٔ فایل مبدأ از فایل‌های بارگذاری‌شده و صفحه در همان فایل است):\n${rows.join("\n")}`;
}
