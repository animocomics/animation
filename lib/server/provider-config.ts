import type { ProviderId, ProviderPublicStatus } from "@/lib/types";
import { DEFAULT_MODELS, PROVIDER_LABELS } from "./providers";
import { decryptSecret, encryptSecret } from "./secret-crypto";
import type { KayaEgressConfig } from "./kaya-egress";
import { PROVIDER_TRAITS } from "./provider-traits";

const PROVIDER_SECRET_PURPOSE = "nomreh-provider-v1";

export class ProviderConfigError extends Error {
  code = "provider-secret-unreadable";

  constructor() {
    super("کلید سرویس ذخیره‌شده با کلید رمزنگاری این سرور رمزگشایی نشد. درخواست به سرویس‌دهنده فرستاده نشد؛ مدیر سامانه باید کلید را دوباره در پنل وارد و ذخیره کند.");
    this.name = "ProviderConfigError";
  }
}

async function decryptProviderApiKey(payload: string): Promise<string> {
  try {
    const apiKey = await decryptSecret(payload, PROVIDER_SECRET_PURPOSE);
    if (!apiKey) throw new Error("empty secret");
    return apiKey;
  } catch {
    throw new ProviderConfigError();
  }
}

interface ProviderRow {
  provider: ProviderId;
  model: string;
  encrypted_api_key: string;
  key_hint: string;
  updated_at: string;
}

async function findProviderRow(): Promise<ProviderRow | undefined> {
  return (await import("./db")).getDb().prepare("SELECT * FROM provider_settings WHERE id = 1").get() as ProviderRow | undefined;
}

export async function getProviderEgressConfig(): Promise<KayaEgressConfig> {
  const { getKayaEgress } = await import("./kaya-egress-store");
  const status = await getKayaEgress();
  return { bindAddress: status.bindAddress, host: status.host };
}

export async function getProviderStatus(includeKeyHint = false): Promise<ProviderPublicStatus> {
  const row = await findProviderRow();
  if (!row) return { configured: false, provider: "openai", model: DEFAULT_MODELS.openai, providerLabel: PROVIDER_LABELS.openai };
  let readable = false;
  try {
    readable = Boolean(await decryptSecret(row.encrypted_api_key, PROVIDER_SECRET_PURPOSE));
  } catch {
    // A ciphertext row is not a working connection when this runtime cannot decrypt it.
    // Keep the login/layout alive, but never tell teachers that the service is ready.
    readable = false;
  }
  return {
    configured: readable,
    provider: row.provider,
    model: row.model,
    providerLabel: PROVIDER_LABELS[row.provider],
    keyHint: includeKeyHint && readable ? row.key_hint || undefined : undefined,
    updatedAt: row.updated_at,
  };
}

/**
 * The stored configuration, or an empty one when nothing is saved yet.
 *
 * The admin panel's first action is reading the model list of a provider whose key has not been
 * saved — that is the normal first step, not an error. `getProviderConfig` throws in that state
 * (grading must never run unconfigured), so the routes that only *read* something use this.
 */
export async function getProviderConfigOrEmpty(): Promise<{
  provider: ProviderId | null;
  model: string;
  apiKey: string;
  egress: KayaEgressConfig;
}> {
  const row = await findProviderRow();
  const egress = await getProviderEgressConfig();
  if (!row?.encrypted_api_key) return { provider: null, model: "", apiKey: "", egress };
  return { provider: row.provider, model: row.model, apiKey: await decryptProviderApiKey(row.encrypted_api_key), egress };
}

export async function getProviderConfig(): Promise<{
  provider: ProviderId;
  model: string;
  apiKey: string;
  /** Source address and host override for Kaya, empty when unset. */
  egress: KayaEgressConfig;
}> {
  const row = await findProviderRow();
  if (!row?.encrypted_api_key) throw new Error("اتصال هوش مصنوعی هنوز توسط مدیر سامانه پیکربندی نشده است.");
  // Read the egress setting on every call: it changes only when the operator
  // saves it, and a stale source address is exactly the failure it exists to fix.
  const egress = await getProviderEgressConfig();
  const apiKey = await decryptProviderApiKey(row.encrypted_api_key);
  return { provider: row.provider, model: row.model, apiKey, egress };
}

/**
 * A host override that would send OpenRouter traffic somewhere else.
 *
 * The stored host was built for the Iranian gateways: Kaya's mirror and GapGPT's two
 * documented hosts. If it is left set and the operator switches to OpenRouter, that host
 * is still where the request goes — possibly the Kaya mirror, i.e. a different company
 * and a different bill, or a legitimate OpenRouter mirror the operator chose on purpose.
 * The app cannot tell those apart, so it honours the setting (an explicit choice is the
 * operator's) and says so in the panel, instead of silently redirecting or silently
 * ignoring. `NOMREH_ALLOW_OPENROUTER_HOST_MISMATCH` is not needed: this is a warning,
 * never a block.
 */
export function openRouterHostWarning(provider: ProviderId, egress: KayaEgressConfig): string | null {
  if (provider !== "openrouter") return null;
  const host = (egress.host || "").trim();
  if (!host) return null;
  if (/openrouter\.ai/i.test(host) || /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(host)) return null;
  return `درخواست‌های OpenRouter به «${host}» فرستاده می‌شوند، نه به openrouter.ai. اگر این آدرس را برای کایا یا GapGPT تنظیم کرده‌اید، پاکش کنید؛ وگرنه برگه‌ها به سرور دیگری می‌روند و هزینه هم جای دیگری حساب می‌شود.`;
}

export async function disconnectProviderConfig(): Promise<ProviderPublicStatus> {
  (await import("./db")).getDb().prepare("DELETE FROM provider_settings WHERE id = 1").run();
  return getProviderStatus(true);
}

export async function saveProviderConfig(input: { provider: ProviderId; model?: string; apiKey?: string }, userId: string): Promise<ProviderPublicStatus> {
  // Derived from the type rather than repeated, so adding a provider cannot leave a
  // stale allow-list that silently rejects it at save time.
  if (!Object.keys(PROVIDER_TRAITS).includes(input.provider)) throw new Error("ارائه‌دهنده انتخاب‌شده معتبر نیست.");
  const previous = await findProviderRow();
  const providerChanged = previous && previous.provider !== input.provider;
  const apiKey = input.apiKey?.trim() || (!providerChanged && previous ? await decryptProviderApiKey(previous.encrypted_api_key) : "");
  if (!apiKey) throw new Error("کلید API را وارد کنید.");
  if (apiKey.length < 12) throw new Error("کلید API کوتاه‌تر از حد انتظار است.");
  const model = input.model?.trim() || DEFAULT_MODELS[input.provider];
  const hint = `•••• ${apiKey.slice(-4)}`;
  const encryptedApiKey = await encryptSecret(apiKey, PROVIDER_SECRET_PURPOSE);
  if (await decryptSecret(encryptedApiKey, PROVIDER_SECRET_PURPOSE) !== apiKey) {
    throw new Error("کلید سرویس پس از رمزنگاری قابل بازیابی نبود؛ تنظیم قبلی دست‌نخورده ماند.");
  }
  const values = [input.provider, model, encryptedApiKey, hint, new Date().toISOString(), userId];
  const sql = `INSERT INTO provider_settings (id, provider, model, encrypted_api_key, key_hint, updated_at, updated_by)
    VALUES (1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, model=excluded.model,
      encrypted_api_key=excluded.encrypted_api_key, key_hint=excluded.key_hint,
      updated_at=excluded.updated_at, updated_by=excluded.updated_by`;
  (await import("./db")).getDb().prepare(sql).run(...values);
  // Verify the persisted row through the same read/decrypt path teachers use before
  // reporting success. A ciphertext present in SQLite is not enough to be a connection.
  const verified = await getProviderConfig();
  if (verified.provider !== input.provider || verified.model !== model || verified.apiKey !== apiKey) {
    throw new Error("تنظیم ذخیره شد، اما بازخوانی و رمزگشایی آن با مقدار آزموده‌شده تطابق نداشت؛ اتصال فعال اعلام نشد.");
  }
  return getProviderStatus(true);
}
