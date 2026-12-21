import type { ProviderId } from "../types";
import { OPENROUTER_FREE_FALLBACKS } from "../provider-catalog";

/** Absolute ceiling enforced by the application, independent of any vendor's limits. */
export const MAX_OUTPUT_TOKENS = 65_536;
export const DEFAULT_MAX_OUTPUT_TOKENS = MAX_OUTPUT_TOKENS;

/**
 * Catalogue limits are useful when the vendor exposes them (Gemini's outputTokenLimit,
 * or an OpenAI-compatible catalogue's top_provider.max_completion_tokens). Keep them in
 * memory only: they are hints from the live catalogue, not user settings, and expire so
 * a changed upstream model limit is not kept forever.
 */
const MODEL_LIMIT_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHED_MODELS = 4096;
const discoveredLimits = new Map<string, { maxOutputTokens: number; expiresAt: number }>();

function modelKey(provider: string, model: string): string {
  return `${String(provider || "").trim().toLowerCase()}\u0000${String(model || "").trim().toLowerCase()}`;
}

function positiveInteger(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Record a provider-published output ceiling from model discovery; values above the app cap are clamped. */
export function rememberProviderModelOutputLimit(provider: ProviderId | string, model: string, rawLimit: unknown): void {
  const limit = positiveInteger(rawLimit);
  const key = modelKey(provider, model);
  if (!model.trim() || !limit) return;

  discoveredLimits.delete(key);
  discoveredLimits.set(key, {
    maxOutputTokens: Math.min(MAX_OUTPUT_TOKENS, limit),
    expiresAt: Date.now() + MODEL_LIMIT_TTL_MS,
  });
  while (discoveredLimits.size > MAX_CACHED_MODELS) {
    const oldest = discoveredLimits.keys().next().value;
    if (oldest === undefined) break;
    discoveredLimits.delete(oldest);
  }
}

function discoveredModelLimit(provider: ProviderId | string, model: string): number | null {
  const key = modelKey(provider, model);
  const cached = discoveredLimits.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    discoveredLimits.delete(key);
    return null;
  }
  // Touch the entry so frequently selected models are least likely to be evicted.
  discoveredLimits.delete(key);
  discoveredLimits.set(key, cached);
  return cached.maxOutputTokens;
}

/**
 * A conservative fallback used if a catalogue did not publish a limit or the operator typed
 * a model ID manually. It preserves the ceilings already used by the adapters, except for newer
 * Gemini families whose API supports larger completions. The exact catalogue value, when present,
 * always takes precedence.
 */
export function providerModelOutputLimit(provider: ProviderId | string, model: string): number {
  const name = String(model || "").trim().toLowerCase();
  const providerId = String(provider || "").trim().toLowerCase();
  if (!name) return MAX_OUTPUT_TOKENS;

  // The OpenRouter free alias can select a different upstream on retry. Use one conservative
  // ceiling for the alias and every free candidate: if discovery publishes a lower cap for any
  // possible fallback, the planner and all retries adopt that shared lower value too.
  if (providerId === "openrouter" && (name === "openrouter/free" || /:free$/.test(name))) {
    const knownFreeLimits = OPENROUTER_FREE_FALLBACKS
      .map((candidate) => discoveredModelLimit(providerId, candidate))
      .filter((limit): limit is number => limit !== null);
    const selectedLimit = discoveredModelLimit(providerId, model);
    if (selectedLimit !== null) knownFreeLimits.push(selectedLimit);
    return Math.min(8_192, ...knownFreeLimits);
  }

  const discovered = discoveredModelLimit(provider, model);
  if (discovered !== null) return discovered;

  // Gemini's published model cards expose outputTokenLimit at discovery. For manually entered IDs,
  // keep the known 2.5+ families at the platform ceiling and the older/unknown generations at 8K.
  if (providerId === "gemini") {
    if (/(?:^|\/)gemini-(?:2\.5|3(?:[.-]|$)|4(?:[.-]|$))/.test(name)) return MAX_OUTPUT_TOKENS;
    if (/(?:^|\/)gemini-/.test(name)) return 8_192;
  }

  // Keep the established direct OpenAI limit for GPT-4o; other model IDs retain the existing
  // 32K request ceiling unless their account catalogue reports a more specific maximum.
  if (providerId === "openai" && /gpt-4o/.test(name)) return 16_384;

  // Gateways often publish the upstream model's actual completion ceiling in their catalogue.
  // Before discovery (or for a manually typed model), use the established 32K safe request cap.
  if (/(?:^|\/)gpt-4o(?:[-./:]|$)/.test(name)) return 16_384;
  if (/(?:^|\/)gemini-(?:2\.5|3(?:[.-]|$)|4(?:[.-]|$))/.test(name)) return MAX_OUTPUT_TOKENS;
  return 32_768;
}

function configuredLimit(
  raw: string | undefined,
  fallback: number,
  minimum: number,
): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(minimum, Math.floor(parsed)));
}

/**
 * The one completion budget shared by the call planner, primary provider request and fallback.
 * Per-call and global settings can lower the ceiling; neither can raise the actual model limit.
 */
export function effectiveOutputTokenLimit(
  provider: ProviderId | string,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const globalLimit = configuredLimit(env.NOMREH_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS, 1024);
  const perCallText = String(env.NOMREH_CALL_OUTPUT_TOKENS ?? "").trim();
  const perCallValue = Number(perCallText);
  const perCallLimit = perCallText && Number.isFinite(perCallValue) && perCallValue > 0
    ? Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(perCallValue)))
    : globalLimit;
  const modelLimit = providerModelOutputLimit(provider, model);
  return Math.max(1, Math.min(globalLimit, perCallLimit, modelLimit, MAX_OUTPUT_TOKENS));
}
