import assert from "node:assert/strict";
import test from "node:test";
import { FALLBACK_MODEL_OPTIONS, mergeModelOptions, RECOMMENDED_MODELS } from "../lib/provider-catalog";
import { callBudget } from "../lib/server/context-budget";
import { discoverProviderModels, providerResponseError } from "../lib/server/provider-models";

async function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init || {})) as typeof fetch;
  try { await run(); } finally { globalThis.fetch = original; }
}

test("current offline catalog includes Gemini 3.7, 3.8 and 4 with free-tier 3.8 recommended", () => {
  assert.equal(RECOMMENDED_MODELS.gemini, "gemini-3.8-flash");
  for (const id of ["gemini-3.7-flash", "gemini-3.8-flash", "gemini-4-argon"]) assert.ok(FALLBACK_MODEL_OPTIONS.gemini.includes(id));
  assert.ok(FALLBACK_MODEL_OPTIONS.openai.includes("gpt-6.1-terra"));
  assert.ok(FALLBACK_MODEL_OPTIONS.inkling.includes("thinkingmachines/Inkling:peft:262144:sampling-nvfp4"));
});

test("live account discovery extends rather than replaces every legacy model option", () => {
  const legacy = ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-1.5-pro", "gpt-4.1", "gpt-4o"];
  const gemini = mergeModelOptions("gemini", FALLBACK_MODEL_OPTIONS.gemini, ["gemini-future-vision"], legacy);
  for (const id of [...legacy.filter((id) => id.startsWith("gemini-")), "gemini-3.8-flash", "gemini-future-vision"]) assert.ok(gemini.includes(id));
  const openai = mergeModelOptions("openai", FALLBACK_MODEL_OPTIONS.openai, ["gpt-future-vision"], legacy);
  for (const id of ["gpt-4.1", "gpt-4o", "gpt-6.1-terra", "gpt-future-vision"]) assert.ok(openai.includes(id));
});

test("Gemini account discovery follows pagination and keeps text-output GenerateContent models only", async () => {
  const urls: string[] = [];
  await mockFetch((url, init) => {
    urls.push(url);
    assert.equal((init.headers as Record<string, string>)["x-goog-api-key"], "free-gemini-key");
    if (!url.includes("pageToken=next")) return Response.json({
      models: [
        { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"], outputTokenLimit: 16_384 },
        { name: "models/gemini-3.8-flash-tts", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
      ],
      nextPageToken: "next",
    });
    return Response.json({
      models: [
        { name: "models/gemini-4-argon", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.8-live", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: ["generateContent"] },
      ],
    });
  }, async () => {
    const models = await discoverProviderModels({ provider: "gemini", apiKey: "free-gemini-key" });
    assert.deepEqual(models, ["gemini-3.8-flash", "gemini-4-argon", "gemini-3.1-pro-preview"]);
    assert.equal(callBudget({} as NodeJS.ProcessEnv, "gemini", "gemini-3.8-flash").outputTokens, 16_384, "Gemini's published outputTokenLimit wins over the family default");
    assert.equal(urls.length, 2);
    assert.ok(urls[0].includes("pageSize=1000"));
    assert.ok(urls[1].includes("pageToken=next"));
  });
});

test("OpenAI, DeepSeek, MiniMax and Mistral discovery excludes incompatible output or modality models", async () => {
  await mockFetch((url) => {
    if (url.includes("openai")) return Response.json({ data: [
      { id: "gpt-6.1-terra" }, { id: "gpt-image-2.5-sunburst" }, { id: "gpt-realtime-2.1" }, { id: "text-embedding-3-large" },
    ] });
    if (url.includes("deepseek")) return Response.json({ data: [
      { id: "deepseek-flash", input_modalities: ["text", "image"], output_modalities: ["text"] },
      { id: "deepseek-v4-pro", input_modalities: ["text"], output_modalities: ["text"] },
    ] });
    if (url.includes("minimax")) return Response.json({ data: [{ id: "MiniMax-M3.1-Flash" }, { id: "speech-2.8-hd" }, { id: "image-01" }] });
    return Response.json({ data: [
      { id: "mistral-large-4", capabilities: { completion_chat: true, vision: true } },
      { id: "text-only-model", capabilities: { completion_chat: true, vision: false } },
    ] });
  }, async () => {
    assert.deepEqual(await discoverProviderModels({ provider: "openai", apiKey: "openai-test-key" }), ["gpt-6.1-terra"]);
    assert.deepEqual(await discoverProviderModels({ provider: "deepseek", apiKey: "deepseek-test-key" }), ["deepseek-flash"]);
    assert.deepEqual(await discoverProviderModels({ provider: "minimax", apiKey: "minimax-test-key" }), ["MiniMax-M3.1-Flash"]);
    assert.deepEqual(await discoverProviderModels({ provider: "mistral", apiKey: "mistral-test-key" }), ["mistral-large-4"]);
  });
});

test("published model output limits are shared by the planner and clamped to the application ceiling", async () => {
  await mockFetch((url) => {
    assert.equal(url, "https://openrouter.ai/api/v1/models");
    return Response.json({ data: [{
      id: "vision/long-output-model",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      top_provider: { max_completion_tokens: 70_000 },
    }, {
      id: "google/gemma-3-27b-it:free",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      top_provider: { max_completion_tokens: 4096 },
    }] });
  }, async () => {
    const models = await discoverProviderModels({ provider: "openrouter", apiKey: "openrouter-test-key" });
    assert.ok(models.includes("vision/long-output-model"));
    assert.equal(
      callBudget({} as NodeJS.ProcessEnv, "openrouter", "vision/long-output-model").outputTokens,
      65_536,
      "a provider-published 70K limit is cached for planning, then bounded by the application ceiling",
    );
    assert.equal(callBudget({} as NodeJS.ProcessEnv, "openrouter", "openrouter/free").outputTokens, 4096, "the free alias shares the lowest published ceiling of its possible fallback models");
    assert.equal(callBudget({} as NodeJS.ProcessEnv, "openrouter", "google/gemma-3-27b-it:free").outputTokens, 4096, "the retry model uses the same planned free-route ceiling");
  });
});

test("Kaya discovery excludes catalogue-declared text-only models, and keeps unknown models for the image probe", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://kayaai.ir/api/chat/completions");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer kaya-test-key");
    return Response.json({ data: [
      { id: "google/gemma-4-26b-a4b-it:tee", input_modalities: ["text"], output_modalities: ["text"] },
      { id: "google/gemini-2.5-flash", input_modalities: ["text", "image"], output_modalities: ["text"] },
      { id: "z-ai/text-only-chat", capabilities: { vision: false }, output_modalities: ["text"] },
      { id: "new-provider/model-with-unknown-modalities" },
    ] });
  }, async () => {
    const models = await discoverProviderModels({ provider: "kaya", apiKey: "kaya-test-key" });
    assert.ok(!models.includes("google/gemma-4-26b-a4b-it:tee"), "a declared text-only model must not be offered for file reading");
    assert.ok(!models.includes("z-ai/text-only-chat"), "an explicit vision:false capability must be honored");
    assert.ok(models.includes("google/gemini-2.5-flash"), "declared image models remain available");
    assert.ok(models.includes("new-provider/model-with-unknown-modalities"), "unknown metadata is not treated as proof of blindness");
    assert.ok(!models.some((id) => id.startsWith("deepseek/")), "known text-only fallback IDs must not be suggested for image reading");
  });
});

test("Gemini errors explain unrestricted standard keys and free quota instead of hiding Google's response", async () => {
  const unrestricted = await providerResponseError(Response.json({ error: { message: "Unrestricted standard API keys are not supported." } }, { status: 400 }), "gemini", "secret-free-key");
  assert.match(unrestricted.message, /Auth Key/);
  assert.match(unrestricted.message, /رایگان/);
  const quota = await providerResponseError(Response.json({ error: { message: "Quota exceeded" } }, { status: 429 }), "gemini", "secret-free-key");
  assert.match(quota.message, /سهمیهٔ رایگان/);
  assert.equal(quota.status, 429);
  const denied = await providerResponseError(Response.json({ error: { message: "Permission denied for this key" } }, { status: 403 }), "gemini", "secret-free-key");
  assert.equal(denied.status, 400, "provider authorization failures must stay JSON instead of triggering the host's HTML 403 page");
});

test("model discovery goes out directly, with no dispatcher of its own", async () => {
  // The old test asserted that a Shecan agent was attached. The point now is the
  // opposite: discovery must use the platform's own agent so a failure it reports
  // is the failure the vendor sees, not one created by a local detour.
  let init: (RequestInit & { dispatcher?: unknown }) | undefined;
  await mockFetch((_url, options) => {
    init = options as typeof init;
    return Response.json({ models: [{ name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] }] });
  }, async () => {
    await discoverProviderModels({ provider: "gemini", apiKey: "free-gemini-key" });
    assert.equal(init?.dispatcher, undefined, "discovery must not install its own dispatcher");
  });
});
