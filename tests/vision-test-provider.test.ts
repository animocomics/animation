import assert from "node:assert/strict";
import test from "node:test";
import { ProviderError, testProviderVisionCapability } from "../lib/server/providers";

const image = [{ name: "probe.png", type: "image/png" as const, data: "AA==" }];

function responseWithDigit(digit: string): Response {
  return new Response(JSON.stringify({ output_text: JSON.stringify({ digit }) }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("admin vision probe uses the same OpenAI multimodal request builder and checks the read", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests += 1;
    assert.equal(String(url), "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      max_output_tokens: number;
      text: { format: { name: string } };
      input: Array<{ content: Array<{ type: string; image_url?: string }> }>;
    };
    assert.equal(body.model, "gpt-4o");
    assert.equal(body.max_output_tokens, 128, "the probe must have a small output budget");
    assert.equal(body.text.format.name, "nomreh_vision_test");
    assert.ok(body.input[0].content.some((part) => part.type === "input_image" && part.image_url === "data:image/png;base64,AA=="));
    return responseWithDigit("۷");
  }) as typeof fetch;
  try {
    await testProviderVisionCapability({ provider: "openai", model: "gpt-4o", apiKey: "sk-test-provider-vision-123456", files: image });
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("admin probe rejects a model that answers but does not read the expected digit", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => responseWithDigit("1")) as typeof fetch;
  try {
    await assert.rejects(
      () => testProviderVisionCapability({ provider: "openai", model: "gpt-4o", apiKey: "sk-test-provider-vision-123456", files: image }),
      (error: unknown) => error instanceof ProviderError && error.reason === "vision-probe-mismatch",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("known text-only models fail the vision probe before any provider request", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return responseWithDigit("7");
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => testProviderVisionCapability({ provider: "deepseek", model: "deepseek-v4.1-flash", apiKey: "sk-test-provider-vision-123456", files: image }),
      (error: unknown) => error instanceof ProviderError && error.reason === "model-without-vision",
    );
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = original;
  }
});
