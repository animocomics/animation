import type { GradeApiRequest, ProviderId } from "../types";
import { callBudget } from "./context-budget";
import { providerByteLimit } from "./provider-traits";
import { ProviderError } from "./providers";

export type ProviderVisionFile = GradeApiRequest["files"][number];

/** The prompt-side identity of an image; `file` is local to its request batch. */
export type ProviderFileManifestEntry = {
  file: number;
  sourceFile: number;
  name: string;
  role: string;
  /** Original PDF page number, when one image maps to one PDF page. */
  page?: number;
};

export type ProviderFileBatch<T extends { data: string; name: string } = ProviderVisionFile> = {
  files: T[];
  /** Original, zero-based positions. The concatenation of batches must be 0..n-1. */
  indexes: number[];
  /** Same order as `files`, with request-local file numbers. */
  manifest: ProviderFileManifestEntry[];
  bytes: number;
};

export class ProviderFileBatchPlanningError extends Error {
  reason: "invalid-limits" | "manifest-mismatch" | "single-file-too-large";
  fileIndex?: number;
  fileBytes?: number;
  byteLimit?: number;

  constructor(
    reason: ProviderFileBatchPlanningError["reason"],
    message: string,
    details: { fileIndex?: number; fileBytes?: number; byteLimit?: number } = {},
  ) {
    super(message);
    this.name = "ProviderFileBatchPlanningError";
    this.reason = reason;
    Object.assign(this, details);
  }
}

/**
 * Group every prepared image into consecutive provider-sized requests.
 *
 * The provider's attachment limit is per request, not per PDF. Sending a 36-part scan in one
 * request used to pass our own 40-file check and then be refused by vendors that accept only
 * five or ten images. Each image and its manifest now travel together, in order, exactly once.
 * The byte ceiling is applied per batch too, so a large source is not rejected merely because
 * the sum of all of its pages is larger than one request.
 */
export function planProviderFileBatches<T extends { data: string; name: string }>(
  files: T[],
  manifest: ProviderFileManifestEntry[],
  limits: { maxFiles: number; maxBytes: number },
): ProviderFileBatch<T>[] {
  const maxFiles = Math.floor(limits.maxFiles);
  const maxBytes = Math.floor(limits.maxBytes);
  if (!Number.isFinite(maxFiles) || maxFiles < 1 || !Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new ProviderFileBatchPlanningError("invalid-limits", "Provider batch limits must be positive finite numbers.");
  }
  if (files.length !== manifest.length) {
    throw new ProviderFileBatchPlanningError("manifest-mismatch", `Prepared file count ${files.length} did not match manifest count ${manifest.length}.`);
  }
  const identityMismatch = files.findIndex((file, index) => file.name !== manifest[index].name);
  if (identityMismatch >= 0) {
    throw new ProviderFileBatchPlanningError(
      "manifest-mismatch",
      `Prepared file ${identityMismatch + 1} did not match the manifest name at the same position.`,
      { fileIndex: identityMismatch },
    );
  }
  if (!files.length) return [{ files: [], indexes: [], manifest: [], bytes: 0 }];

  const batches: ProviderFileBatch<T>[] = [];
  let currentFiles: T[] = [];
  let currentIndexes: number[] = [];
  let currentBytes = 0;
  const flush = () => {
    if (!currentFiles.length) return;
    batches.push({
      files: currentFiles,
      indexes: currentIndexes,
      manifest: currentIndexes.map((sourceIndex, index) => ({ ...manifest[sourceIndex], file: index + 1 })),
      bytes: currentBytes,
    });
    currentFiles = [];
    currentIndexes = [];
    currentBytes = 0;
  };

  for (const [index, file] of files.entries()) {
    // Base64 byte length is a conservative estimate of the file portion of the provider body.
    const bytes = Buffer.byteLength(file.data, "base64");
    if (bytes > maxBytes) {
      throw new ProviderFileBatchPlanningError(
        "single-file-too-large",
        `Prepared image ${index + 1} is ${bytes} bytes, over the ${maxBytes}-byte per-request limit.`,
        { fileIndex: index, fileBytes: bytes, byteLimit: maxBytes },
      );
    }
    if (currentFiles.length && (currentFiles.length >= maxFiles || currentBytes + bytes > maxBytes)) flush();
    currentFiles.push(file);
    currentIndexes.push(index);
    currentBytes += bytes;
  }
  flush();
  return batches;
}

export type ProviderBatchCallInput<T extends { data: string; name: string } = ProviderVisionFile> = {
  files: T[];
  manifest: ProviderFileManifestEntry[];
  prompt: string;
  batchIndex: number;
  batchCount: number;
};

export type ProviderBatchPlanInput = {
  provider: ProviderId;
  files: ProviderVisionFile[];
  manifest: ProviderFileManifestEntry[];
  maxFilesPerCall?: number;
  maxBytesPerCall?: number;
  maxCalls?: number;
  intervalMs?: number;
};

/** Plan and validate all provider calls without sending a request. */
export function planProviderFileBatchRun(options: ProviderBatchPlanInput): {
  batches: ProviderFileBatch[];
  maxCalls: number;
  maxFiles: number;
  maxBytes: number;
  intervalMs: number;
} {
  const budget = callBudget(process.env, options.provider);
  const maxFiles = options.maxFilesPerCall ?? budget.maxFilesPerCall;
  const maxBytes = options.maxBytesPerCall ?? providerByteLimit(options.provider);
  const maxCalls = options.maxCalls ?? budget.maxCalls;
  const intervalMs = options.intervalMs ?? budget.intervalMs;

  let batches: ProviderFileBatch[];
  try {
    batches = planProviderFileBatches(options.files, options.manifest, { maxFiles, maxBytes });
  } catch (error) {
    if (!(error instanceof ProviderFileBatchPlanningError)) throw error;
    if (error.reason === "single-file-too-large") {
      const file = options.files[error.fileIndex ?? -1];
      const name = file && "name" in file ? `«${String(file.name)}» ` : "";
      throw new ProviderError(
        `تصویر ${name}به‌تنهایی از سقف ${Math.round(maxBytes / (1024 * 1024))} مگابایت هر درخواست بیشتر است؛ هیچ صفحه‌ای ارسال نشد. تصویر را فشرده‌تر کنید.`,
        413,
      );
    }
    if (error.reason === "manifest-mismatch") {
      throw new ProviderError("فهرست صفحه‌های آماده‌شده با تصاویر PDF هماهنگ نیست؛ هیچ تصویری برای خواندن ارسال نشد. دوباره فایل را بارگذاری کنید.", 500);
    }
    throw new ProviderError("محدودیت دسته‌بندی تصاویر معتبر نیست؛ هیچ تصویری برای خواندن ارسال نشد. مدیر سامانه باید تنظیمات سرویس‌دهنده را بررسی کند.", 500);
  }

  if (batches.length > maxCalls) {
    throw new ProviderError(
      `این برگه برای رعایت سقف ${maxFiles} تصویر در هر درخواست به ${batches.length} درخواست نیاز دارد؛ سقف فعلی ${maxCalls} است. هیچ صفحه‌ای حذف یا ارسال نشد. برگه را به چند فایل کوچک‌تر تقسیم کنید.`,
      413,
    );
  }
  return { batches, maxCalls, maxFiles, maxBytes, intervalMs };
}

/**
 * Build and run an ordered sequence of provider-sized calls.
 *
 * The configured call-count cap is checked against the complete plan before the first provider
 * request. A large PDF is either read in full within that cap or refused with an explicit message;
 * it is never truncated. Calls stay sequential, ordered, and report the exact batch that failed, so
 * an incomplete job is never returned as a finished draft.
 */
export async function runProviderFileBatches<T>(options: {
  provider: ProviderId;
  files: ProviderVisionFile[];
  manifest: ProviderFileManifestEntry[];
  buildPrompt: (manifest: ProviderFileManifestEntry[], batchIndex: number, batchCount: number) => string;
  call: (input: ProviderBatchCallInput) => Promise<T>;
  onStep?: (input: { batchIndex: number; batchCount: number; fileCount: number }) => void;
  onCallStart?: () => void;
  onCallSuccess?: () => void;
  maxFilesPerCall?: number;
  maxBytesPerCall?: number;
  maxCalls?: number;
  intervalMs?: number;
}): Promise<{ batches: ProviderFileBatch[]; responses: T[] }> {
  const { batches, intervalMs } = planProviderFileBatchRun(options);
  const responses: T[] = [];
  for (const [batchIndex, batch] of batches.entries()) {
    if (batchIndex > 0 && intervalMs > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    options.onStep?.({ batchIndex, batchCount: batches.length, fileCount: batch.files.length });
    const prompt = options.buildPrompt(batch.manifest, batchIndex, batches.length);
    options.onCallStart?.();
    try {
      responses.push(await options.call({
        files: batch.files,
        manifest: batch.manifest,
        prompt,
        batchIndex,
        batchCount: batches.length,
      }));
      options.onCallSuccess?.();
    } catch (error) {
      if (error instanceof ProviderError && batches.length > 1) {
        throw new ProviderError(
          `خواندن دستهٔ ${batchIndex + 1} از ${batches.length} متوقف شد؛ بخش‌های قبلی پردازش شده‌اند، اما هیچ پیش‌نویس ناقصی ذخیره نشد. ${error.message}`,
          error.status,
          error.reason,
        );
      }
      throw error;
    }
  }
  return { batches, responses };
}
