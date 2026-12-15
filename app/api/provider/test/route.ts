import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, requireAdmin } from "@/lib/server/auth";
import {
  getProviderConfig,
  getProviderConfigOrEmpty,
  getProviderEgressConfig,
  saveProviderConfig,
} from "@/lib/server/provider-config";
import { assertKayaHostAllowed } from "@/lib/server/kaya-egress";
import { ProviderNetworkError } from "@/lib/server/provider-network";
import { ProviderError, testProviderVisionCapability } from "@/lib/server/providers";
import { invalidProviderJsonMessage, isJsonParserErrorMessage, providerErrorHttpStatus } from "@/lib/error-message";
import { PROVIDER_IDS } from "@/lib/provider-catalog";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * A tiny 120x48 PNG with a single large printed 7. It tests the same multimodal
 * provider call the teacher's import uses; a successful text-only call is not enough.
 */
const VISION_TEST_IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAHgAAAAwCAYAAADab77TAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAJ5SURBVHic7ZnPyylRHMa/bszutbNBibKRUMrOr/9CKWEzGytlY83/QBELUrIRSykpm4lJdhZ+jZWSLLGYd3m7tzlv3Zs5k+85n5rV09QzfXqa04xJVVUVOGj5ZXQBjr5wwcjhgpHDBSOHC0YOF4wcLhg5XDByuGDkfLzgxWIBJpPp7VelUjH60d7Cxwvm/AwXjBwuGDlcMAGbzWZ0hbdg+vTfhdvtFnq93j/fdz6fodFoaGaCIMB+vwe73f6GhgajMkq1WlUBQPMql8tG13sbH7/g/+F6vYLP54PL5aKZbzYb8Pv91HvpAZPv4OFwSJSbyWTQyAUWBT8eD6jVasQ8m81S7aM3zAmeTCYgSZJmlkwmIRqNUu+kJ0wJVlUVms0mMRdFEcxmM9VOesPUIUuSJIhEIpqZ1+uF5XIJX19f1HvpCVML7nQ6xKxQKKCTCywt+HA4gNvt1swEQYDdbgcOh4N6L71hZsH9fp+YFYtFlHKBlQXfbjcIBoOgKIpmvl6vIRAIUO9FAyYWPBqNiHLT6TRaucCC4OfzCfV6nZjncjmqfWiDXvB0OoXFYqGZxeNxiMVi1DvRBLVgVVWh1WoRc1EUwWKxUO1EG9SHrNVqBeFwWDPzeDwgyzJYrVbqvWiCesHdbpeYFQoF9HIB84JPpxO4XC5irigKOJ1Oqp2MAO2CB4MBMSuVSkzIBawLvt/vEAwG4Xg8auayLEMoFKLeywhQLng8HhPlplIpZuQCRsGv1+vHDxv5fJ5qH6NBJ3g2m8F8PtfMotEoJBIJ6p2MBJ3gdrtNzFj4sPE3KA9ZnN+gWzDnT7hg5HDByOGCkcMFI4cLRg4XjJxvkEiJDJJjQXMAAAAASUVORK5CYII=";

const schema = z.object({
  provider: z.enum(PROVIDER_IDS),
  model: z.string().trim().min(2).max(120),
  apiKey: z.string().trim().max(500).optional(),
  /** Save only after the image probe passes; then verify the persisted ciphertext by reading it back. */
  saveAfterTest: z.boolean().optional(),
});

const HOST_DRIVEN_PROVIDERS = new Set(["kaya", "gapgpt", "openrouter", "tokenrouter"]);

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const input = schema.parse(await request.json());
    const selectedModel = input.model;
    let apiKey = input.apiKey || "";
    let egress;

    if (apiKey) {
      // A newly entered key can replace a stored ciphertext that no longer decrypts.
      // Only the host override is needed to test it; do not make recovery depend on the old key.
      egress = await getProviderEgressConfig();
    } else {
      const stored = await getProviderConfigOrEmpty();
      if (stored.provider !== input.provider) {
        throw new ProviderError("برای آزمایش این سرویس، کلید همان سرویس را وارد کنید.", 400);
      }
      apiKey = stored.apiKey;
      egress = stored.egress;
    }
    if (apiKey.length < 12) throw new ProviderError("کلید API کوتاه‌تر از حد انتظار است.", 400);

    // The same host and model settings are passed to callProvider as the teacher route.
    // This one small image request proves both the credentials and actual image-input path.
    if (HOST_DRIVEN_PROVIDERS.has(input.provider)) assertKayaHostAllowed(egress);
    await testProviderVisionCapability({
      provider: input.provider,
      model: selectedModel,
      apiKey,
      egress,
      files: [{
        name: "nomreh-vision-test.png",
        type: "image/png",
        data: VISION_TEST_IMAGE,
      }],
    });

    if (!input.saveAfterTest) {
      return NextResponse.json({
        ok: true,
        saved: false,
        message: "کلید و مدل تأیید شدند؛ مدل تصویر آزمون را خواند. هیچ تنظیمی ذخیره نشد.",
      });
    }

    // Save with the exact credentials that just passed the image probe. saveProviderConfig
    // re-reads/decrypts the persisted row using getProviderConfig (the teacher's real path)
    // and compares provider, model, and plaintext key before it can report success.
    const status = await saveProviderConfig({ provider: input.provider, model: selectedModel, apiKey }, admin.id);
    const saved = await getProviderConfig();
    if (!status.configured || saved.provider !== input.provider || saved.model !== selectedModel || saved.apiKey !== apiKey) {
      throw new ProviderError("آزمون تصویر موفق بود، اما تنظیم ذخیره‌شده از مسیر درخواست معلم با همان کلید رمزگشایی نشد؛ اتصال فعال اعلام نشد.", 500, "stored-config-unreadable");
    }

    return NextResponse.json({
      ok: true,
      saved: true,
      status,
      message: "مدل تصویر آزمون را خواند؛ همان تنظیم ذخیره و از مسیر واقعی خواندن و رمزگشایی شد.",
    });
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: "سرویس‌دهنده، مدل و کلید را بررسی کنید." }, { status: 400 });
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (isJsonParserErrorMessage(error)) return NextResponse.json({ error: invalidProviderJsonMessage() }, { status: 502 });
    if (error instanceof ProviderError) return NextResponse.json({ error: error.message }, { status: providerErrorHttpStatus(error.status) });
    if (error instanceof ProviderNetworkError) return NextResponse.json({ error: error.message }, { status: 502 });
    const message = error instanceof Error ? error.message : "آزمون اتصال کامل نشد.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
