import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { ACCEPTED_FILE_TYPES } from "@/lib/file-constraints";
import { providerByteLimit, providerMaxFiles } from "@/lib/server/provider-traits";
import { preparePageImages } from "@/lib/server/pdf-vision";
import { AuthError, requireAdmin } from "@/lib/server/auth";
import { getProviderConfig } from "@/lib/server/provider-config";
import { ProviderError, callProvider } from "@/lib/server/providers";
import { ProviderNetworkError } from "@/lib/server/provider-network";
import { providerErrorHttpStatus } from "@/lib/error-message";
import { ProviderRateLimitError } from "@/lib/server/provider-rate-limit";
import { recordProviderFailure } from "@/lib/server/provider-failure-log";
import { adminChatErrorCode, buildAdminChatPrompt, parseAdminChatHistory, safeAdminChatDiagnostic } from "@/lib/server/admin-provider-chat";
import type { GradeApiRequest } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MB = 1024 * 1024;
const MAX_FILES = 8;
const MAX_FILE_BYTES = 12 * MB;
const MAX_TOTAL_FILE_BYTES = 20 * MB;
const MAX_REQUEST_BYTES = 22 * MB;
const MAX_TEXT_BYTES = 200_000;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_TEXT_CHARS = 40_000;
const TEXT_EXTENSIONS = new Set(["txt", "md", "csv", "json"]);
const TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "application/json"]);
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
};

type VisionFile = GradeApiRequest["files"][number];
type TextAttachment = { name: string; text: string };

function fileExtension(name: string): string {
  return name.toLowerCase().split(".").pop() || "";
}

function safeFileName(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() || "پیوست";
  return base.replace(/[\u0000-\u001f\u007f]/g, "_").slice(0, 120) || "پیوست";
}

function fileMime(file: File): string {
  const extension = fileExtension(file.name);
  const expected = MIME_BY_EXTENSION[extension];
  const supplied = file.type.toLowerCase().trim();
  if (!supplied || supplied === "application/octet-stream") return expected || "";
  if (expected && (ACCEPTED_FILE_TYPES as readonly string[]).includes(expected)) return expected;
  if (TEXT_EXTENSIONS.has(extension) && TEXT_TYPES.has(supplied)) return expected || supplied;
  return supplied;
}

function validateSignature(name: string, type: string, bytes: Uint8Array): void {
  const has = (values: number[]) => values.every((value, index) => bytes[index] === value);
  const valid = type === "application/pdf"
    ? new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-"
    : type === "image/png"
      ? has([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      : type === "image/jpeg"
        ? has([0xff, 0xd8, 0xff])
        : type === "image/webp"
          ? new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" && new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP"
          : true;
  if (!valid) throw new ProviderError(`فایل «${name}» با نوع یا پسوند اعلام‌شده هم‌خوان نیست؛ فایل واقعی را دوباره انتخاب کنید.`, 400, "attachment-signature-mismatch");
}

async function readUploads(form: FormData, provider: Awaited<ReturnType<typeof getProviderConfig>>["provider"]): Promise<{ files: VisionFile[]; textFiles: TextAttachment[]; names: string[]; uploadedBytes: number }> {
  const entries = form.getAll("files");
  if (entries.length > MAX_FILES) throw new ProviderError(`حداکثر ${MAX_FILES} پیوست در هر پیام مجاز است.`, 400, "too-many-files");
  const files: VisionFile[] = [];
  const textFiles: TextAttachment[] = [];
  const names: string[] = [];
  let uploadedBytes = 0;
  const maxVisionFiles = providerMaxFiles(provider);

  for (const entry of entries) {
    if (typeof entry === "string" || !(entry instanceof File)) {
      throw new ProviderError("یکی از پیوست‌ها فایل واقعی نیست؛ آن را دوباره انتخاب کنید.", 400, "invalid-attachment");
    }
    const name = safeFileName(entry.name || "پیوست");
    if (entry.size < 1) throw new ProviderError(`فایل «${name}» خالی است.`, 400, "empty-attachment");
    if (entry.size > MAX_FILE_BYTES) throw new ProviderError(`فایل «${name}» از سقف ۱۲ مگابایت بزرگ‌تر است.`, 413, "attachment-too-large");
    uploadedBytes += entry.size;
    if (uploadedBytes > MAX_TOTAL_FILE_BYTES) throw new ProviderError("مجموع پیوست‌ها از سقف ۲۰ مگابایت بیشتر است؛ فایل‌ها را در چند پیام بفرستید.", 413, "attachments-too-large");

    const type = fileMime(entry);
    const extension = fileExtension(name);
    const isText = TEXT_EXTENSIONS.has(extension) && TEXT_TYPES.has(type);
    const isVision = (ACCEPTED_FILE_TYPES as readonly string[]).includes(type);
    if (!isText && !isVision) {
      throw new ProviderError(`قالب فایل «${name}» پشتیبانی نمی‌شود. تصویر JPG/PNG/WebP، PDF، TXT، MD، CSV یا JSON بفرستید.`, 415, "unsupported-attachment");
    }

    const bytes = new Uint8Array(await entry.arrayBuffer());
    if (isText) {
      if (bytes.byteLength > MAX_TEXT_BYTES) throw new ProviderError(`فایل متنی «${name}» از سقف ۲۰۰ کیلوبایت بزرگ‌تر است.`, 413, "text-attachment-too-large");
      if (bytes.includes(0)) throw new ProviderError(`فایل «${name}» متن ساده نیست یا دادهٔ دودویی دارد.`, 400, "invalid-text-attachment");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new ProviderError(`فایل متنی «${name}» UTF-8 معتبر نیست؛ آن را با UTF-8 ذخیره کنید.`, 400, "invalid-text-encoding"); }
      if (text.length > MAX_TEXT_CHARS) throw new ProviderError(`متن «${name}» بیشتر از ${MAX_TEXT_CHARS.toLocaleString("fa-IR")} نویسه است؛ کوتاه‌ترش کنید.`, 413, "text-attachment-too-long");
      textFiles.push({ name, text });
      names.push(name);
      continue;
    }

    validateSignature(name, type, bytes);
    const source: VisionFile = { name, type, data: Buffer.from(bytes).toString("base64") };
    const prepared = await preparePageImages(source, {
      provider,
      maxParts: 1,
      lineParts: 1,
      maxTotalParts: maxVisionFiles,
      onPdfPageCount: (pageCount) => {
        if (pageCount > maxVisionFiles) {
          throw new ProviderError(`PDF «${name}» ${pageCount} صفحه دارد، اما این مدل در هر پیام حداکثر ${maxVisionFiles} تصویر می‌پذیرد. PDF را کوتاه‌تر یا صفحات مهم را جدا کنید.`, 413, "too-many-pdf-pages");
        }
      },
    });
    if (files.length + prepared.length > maxVisionFiles) {
      throw new ProviderError(`این مدل حداکثر ${maxVisionFiles} تصویر در هر درخواست می‌پذیرد؛ پیوست‌ها ${files.length + prepared.length} تصویر می‌سازند.`, 413, "provider-image-limit");
    }
    files.push(...prepared);
    names.push(name);
  }
  return { files, textFiles, names, uploadedBytes };
}

export async function POST(request: Request) {
  const requestId = randomUUID();
  let config: Awaited<ReturnType<typeof getProviderConfig>> | undefined;
  let providerAttempted = false;
  const startedAt = Date.now();
  try {
    await requireAdmin();
    const contentLength = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
      throw new ProviderError("درخواست چت از سقف ۲۲ مگابایت بزرگ‌تر است؛ پیوست‌ها را کوچک‌تر کنید.", 413, "chat-request-too-large");
    }
    const form = await request.formData();
    const messageEntry = form.get("message");
    const message = typeof messageEntry === "string" ? messageEntry.trim() : "";
    if (message.length > MAX_MESSAGE_CHARS) throw new ProviderError(`پیام حداکثر ${MAX_MESSAGE_CHARS.toLocaleString("fa-IR")} نویسه می‌تواند باشد.`, 413, "message-too-long");
    const historyEntry = form.get("history");
    const history = parseAdminChatHistory(typeof historyEntry === "string" ? historyEntry : "");
    config = await getProviderConfig();
    const uploads = await readUploads(form, config.provider);
    if (!message && !uploads.names.length) throw new ProviderError("یک پیام بنویسید یا دست‌کم یک فایل پیوست کنید.", 400, "empty-chat-input");
    const effectiveMessage = message || "فایل‌های پیوست را بررسی کن و دقیق بگو چه می‌بینی.";
    const prompt = buildAdminChatPrompt({ message: effectiveMessage, history, textFiles: uploads.textFiles });
    const estimatedBytes = Buffer.byteLength(prompt, "utf8") + uploads.files.reduce((sum, file) => sum + Buffer.byteLength(file.data, "utf8") + Buffer.byteLength(file.name, "utf8") + 128, 0);
    const limit = providerByteLimit(config.provider);
    if (estimatedBytes > limit) {
      throw new ProviderError(`درخواست آماده‌شده حدود ${(estimatedBytes / MB).toFixed(1)} مگابایت است و از سقف تقریبی ${config.provider} (${(limit / MB).toFixed(0)} مگابایت) بیشتر می‌شود؛ پیوست‌ها را کوچک‌تر یا کمتر کنید.`, 413, "provider-request-too-large");
    }

    providerAttempted = true;
    const result = await callProvider({
      ...config,
      task: "admin-chat",
      prompt,
      files: uploads.files,
    });
    return NextResponse.json({
      ok: true,
      requestId,
      response: result.result.text,
      provider: config.provider,
      model: config.model,
      usage: result.usage,
      elapsedMs: Date.now() - startedAt,
      attachments: uploads.names,
      imageParts: uploads.files.length,
      uploadedBytes: uploads.uploadedBytes,
    });
  } catch (error) {
    const auth = error instanceof AuthError;
    const providerError = error instanceof ProviderError;
    const httpStatus = auth
      ? error.status
      : providerError
        ? providerErrorHttpStatus(error.status)
        : error instanceof ProviderRateLimitError
          ? 429
          : error instanceof ProviderNetworkError
            ? 502
            : config
              ? 500
              : 400;
    const apiKey = config?.apiKey || "";
    const diagnostic = safeAdminChatDiagnostic(error, apiKey);
    const human = safeAdminChatDiagnostic(error, apiKey);
    const code = adminChatErrorCode(error);
    if (config && providerAttempted && !auth) {
      recordProviderFailure({
        hostname: config.provider,
        provider: config.provider,
        model: config.model,
        code: code || `HTTP_${httpStatus}`,
        detail: diagnostic,
        attempt: 1,
      });
    }
    return NextResponse.json({
      ok: false,
      requestId,
      error: human,
      diagnostic,
      status: providerError ? error.status : httpStatus,
      code: code || undefined,
      reason: providerError ? error.reason : undefined,
      provider: config?.provider,
      model: config?.model,
      at: new Date().toISOString(),
    }, { status: httpStatus });
  }
}
