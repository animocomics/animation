import type { ProviderId } from "../types";

/**
 * What each provider can be asked to do, in one place.
 *
 * These three traits used to be spread over five files as inline arrays and
 * ternaries. Every new provider meant remembering all five, and forgetting one
 * failed silently in a way that looked like a vendor problem:
 *
 *  - `chatOnly` sends everything through Chat Completions. A provider in this set
 *    is routed through the Kaya-style call, which is genuinely the same wire
 *    format, so the two share one implementation instead of two copies.
 *  - `convertsPdf` rasterises PDF pages before sending, because the vendor will
 *    not take a raw PDF upload.
 *  - `byteLimit` is the request size that vendor is known to accept.
 */
export interface ProviderTraits {
  chatOnly: boolean;
  convertsPdf: boolean;
  byteLimit: number;
  /**
   * How many page images one request may carry.
   *
   * This is the limit nobody documents and everybody hits: the context window says a call could
   * hold twelve pages, the provider answers 400 because it accepts five images. The number is
   * conservative on purpose — sending fewer images per call only costs another call, while sending
   * too many costs the whole sheet.
   */
  maxFilesPerCall: number;
}

const MB = 1024 * 1024;

export const PROVIDER_TRAITS: Record<ProviderId, ProviderTraits> = {
  openai: { chatOnly: false, convertsPdf: false, byteLimit: 40 * MB, maxFilesPerCall: 10 },
  gemini: { chatOnly: false, convertsPdf: false, byteLimit: 14 * MB, maxFilesPerCall: 10 },
  deepseek: { chatOnly: false, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  zai: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  minimax: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  inkling: { chatOnly: false, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  mistral: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  kaya: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  // GapGPT is an OpenAI-compatible gateway: one key, one endpoint, many vendors.
  // It does not accept a raw PDF on the chat path, so pages are rasterised first.
  gapgpt: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  // OpenRouter is an OpenAI-compatible router over hundreds of models. It accepts the
  // Chat Completions contract, and a raw PDF only on providers that support it, so pages
  // are rasterised first — the same rule as every other gateway here.
  openrouter: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
  // TokenRouter is the same kind of gateway: OpenAI-compatible Chat Completions, no raw PDF on
  // the chat path. Whether the *selected model* can see is a separate question, answered by
  // vision-capability.ts, because one key fronts both blind and seeing models.
  tokenrouter: { chatOnly: true, convertsPdf: true, byteLimit: 24 * MB, maxFilesPerCall: 5 },
};

/** True when the provider is reached over Chat Completions rather than Responses. */
export function isChatCompletionsProvider(provider: ProviderId): boolean {
  return PROVIDER_TRAITS[provider].chatOnly;
}

/** True when PDF pages must be rendered to images before they are sent. */
export function providerNeedsPdfRaster(provider: ProviderId): boolean {
  return PROVIDER_TRAITS[provider].convertsPdf;
}

/**
 * How many page images one request may carry, vendor first and operator second.
 *
 * The operator's number wins because it is the one with evidence behind it: a key that said "no"
 * to six images knows more than a table in this file.
 */
export function providerMaxFiles(provider: ProviderId, configured?: string): number {
  const text = String(configured ?? "").trim();
  const value = Number(text);
  if (text && Number.isFinite(value) && value >= 1) return Math.min(30, Math.max(1, Math.round(value)));
  return PROVIDER_TRAITS[provider].maxFilesPerCall;
}

/** The largest request body this provider is known to accept. */
export function providerByteLimit(provider: ProviderId): number {
  return PROVIDER_TRAITS[provider].byteLimit;
}
