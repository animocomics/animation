import assert from "node:assert/strict";
import test from "node:test";
import { planProviderFileBatches, ProviderFileBatchPlanningError, runProviderFileBatches } from "../lib/server/provider-file-batches";
import { ProviderError } from "../lib/server/providers";

function makeFiles(count: number, bytes = 8) {
  const files = Array.from({ length: count }, (_, index) => ({
    name: `page-${index + 1}.jpg`,
    type: "image/jpeg" as const,
    data: Buffer.alloc(bytes, index + 1).toString("base64"),
  }));
  const manifest = files.map((file, index) => ({ file: index + 1, sourceFile: index + 1, name: file.name, role: "سؤال و کلید با هم" }));
  return { files, manifest };
}

test("provider file batches honor the attachment cap and carry every image in order", () => {
  const { files, manifest } = makeFiles(12);
  const batches = planProviderFileBatches(files, manifest, { maxFiles: 5, maxBytes: 1024 });
  assert.deepEqual(batches.map((batch) => batch.files.length), [5, 5, 2]);
  assert.deepEqual(batches.flatMap((batch) => batch.indexes), Array.from({ length: 12 }, (_, index) => index));
  assert.deepEqual(batches.flatMap((batch) => batch.files.map((file) => file.name)), files.map((file) => file.name));
  assert.deepEqual(batches.flatMap((batch) => batch.manifest.map((entry) => entry.sourceFile)), manifest.map((entry) => entry.sourceFile));
  assert.deepEqual(batches.flatMap((batch) => batch.manifest.map((entry) => entry.role)), manifest.map((entry) => entry.role));
  for (const batch of batches) {
    assert.ok(batch.files.length <= 5);
    assert.deepEqual(batch.manifest.map((entry) => entry.file), batch.files.map((_, index) => index + 1));
    assert.deepEqual(batch.manifest.map((entry) => entry.name), batch.files.map((file) => file.name));
  }
});

test("provider file batches also split on per-request bytes", () => {
  const { files, manifest } = makeFiles(5, 7);
  const batches = planProviderFileBatches(files, manifest, { maxFiles: 10, maxBytes: 14 });
  assert.deepEqual(batches.map((batch) => batch.files.length), [2, 2, 1]);
  assert.ok(batches.every((batch) => batch.bytes <= 14));
});

test("a single image above the provider byte limit is named before any request", () => {
  const { files, manifest } = makeFiles(2, 12);
  assert.throws(
    () => planProviderFileBatches(files, manifest, { maxFiles: 5, maxBytes: 10 }),
    (error: unknown) => error instanceof ProviderFileBatchPlanningError && error.reason === "single-file-too-large" && error.fileIndex === 0,
  );
});

test("a mismatched image manifest refuses instead of losing page identity", () => {
  const { files, manifest } = makeFiles(2);
  assert.throws(
    () => planProviderFileBatches(files, manifest.slice(1), { maxFiles: 5, maxBytes: 1024 }),
    (error: unknown) => error instanceof ProviderFileBatchPlanningError && error.reason === "manifest-mismatch",
  );
  const wrongIdentity = structuredClone(manifest);
  wrongIdentity[1].name = "wrong-page.jpg";
  assert.throws(
    () => planProviderFileBatches(files, wrongIdentity, { maxFiles: 5, maxBytes: 1024 }),
    (error: unknown) => error instanceof ProviderFileBatchPlanningError && error.reason === "manifest-mismatch" && error.fileIndex === 1,
  );
});

test("the import runner calls a five-image provider in ordered batches and tracks progress", async () => {
  const { files, manifest } = makeFiles(11);
  const seen: string[][] = [];
  const prompts: string[] = [];
  const steps: number[] = [];
  let started = 0;
  let succeeded = 0;
  const result = await runProviderFileBatches({
    provider: "openrouter",
    files,
    manifest,
    maxBytesPerCall: 1024,
    buildPrompt: (batchManifest, batchIndex, batchCount) => JSON.stringify({ batchIndex, batchCount, manifest: batchManifest }),
    onStep: ({ batchIndex }) => steps.push(batchIndex),
    onCallStart: () => { started += 1; },
    onCallSuccess: () => { succeeded += 1; },
    call: async ({ files: batchFiles, prompt }) => {
      seen.push(batchFiles.map((file) => file.name));
      prompts.push(prompt);
      return batchFiles.length;
    },
  });
  assert.deepEqual(seen.map((batch) => batch.length), [5, 5, 1]);
  assert.deepEqual(seen.flat(), files.map((file) => file.name));
  assert.deepEqual(steps, [0, 1, 2]);
  assert.equal(started, 3);
  assert.equal(succeeded, 3);
  assert.deepEqual(result.responses, [5, 5, 1]);
  for (const prompt of prompts) {
    const parsed = JSON.parse(prompt) as { manifest: Array<{ file: number }> };
    assert.deepEqual(parsed.manifest.map((entry) => entry.file), parsed.manifest.map((_, index) => index + 1));
  }
});

test("an explicitly configured request-call cap can permit a 41-batch import", async () => {
  const { files, manifest } = makeFiles(41);
  let calls = 0;
  const result = await runProviderFileBatches({
    provider: "openrouter",
    files,
    manifest,
    maxFilesPerCall: 1,
    maxBytesPerCall: 1024,
    maxCalls: 41,
    buildPrompt: (_batchManifest, batchIndex, batchCount) => `${batchIndex + 1}/${batchCount}`,
    call: async ({ files: batchFiles }) => {
      calls += 1;
      return batchFiles[0].name;
    },
  });
  assert.equal(calls, 41);
  assert.equal(result.batches.length, 41);
  assert.deepEqual(result.responses, files.map((file) => file.name));
});

test("an import beyond its configured call budget is refused before any provider request", async () => {
  const { files, manifest } = makeFiles(41);
  let calls = 0;
  await assert.rejects(
    runProviderFileBatches({
      provider: "openrouter",
      files,
      manifest,
      maxFilesPerCall: 1,
      maxBytesPerCall: 1024,
      maxCalls: 40,
      buildPrompt: () => "prompt",
      call: async () => { calls += 1; return true; },
    }),
    (error: unknown) => error instanceof ProviderError && error.status === 413 && /41 درخواست/.test(error.message) && /هیچ صفحه‌ای حذف یا ارسال نشد/.test(error.message),
  );
  assert.equal(calls, 0);
});

test("the import runner refuses an explicitly configured overlong plan before spending a provider request", async () => {
  const { files, manifest } = makeFiles(3);
  let calls = 0;
  await assert.rejects(
    runProviderFileBatches({
      provider: "openrouter",
      files,
      manifest,
      maxFilesPerCall: 1,
      maxBytesPerCall: 1024,
      maxCalls: 2,
      buildPrompt: () => "prompt",
      call: async () => { calls += 1; return true; },
    }),
    (error: unknown) => error instanceof ProviderError && error.status === 413 && /3 درخواست/.test(error.message),
  );
  assert.equal(calls, 0);
});

test("text-only digital PDFs still receive one empty-image provider call", async () => {
  let calls = 0;
  const result = await runProviderFileBatches({
    provider: "openrouter",
    files: [],
    manifest: [],
    buildPrompt: (batchManifest) => JSON.stringify(batchManifest),
    call: async ({ files, prompt }) => {
      calls += 1;
      assert.deepEqual(files, []);
      assert.equal(prompt, "[]");
      return "read";
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.responses[0], "read");
});
