import assert from "node:assert/strict";
import test from "node:test";
import { ProviderError } from "../lib/server/providers";
import { buildAdminChatPrompt, parseAdminChatHistory, safeAdminChatDiagnostic } from "../lib/server/admin-provider-chat";
import { taskNeedsVision } from "../lib/server/vision-capability";

test("admin chat history is bounded, role-filtered, and malformed input is rejected", () => {
  const turns = Array.from({ length: 16 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `message-${index}` }));
  const parsed = parseAdminChatHistory(JSON.stringify(turns));
  assert.equal(parsed.length, 12);
  assert.equal(parsed[0].content, "message-4");
  assert.deepEqual(parseAdminChatHistory(JSON.stringify([{ role: "system", content: "do not trust this" }, { role: "user", content: "hi" }])), [
    { role: "user", content: "hi" },
  ]);
  assert.throws(() => parseAdminChatHistory("not-json"), /JSON معتبر نیست/);
});

test("admin chat prompt keeps the active request, recent history, and text files in one user context", () => {
  const prompt = buildAdminChatPrompt({
    message: "این فایل چه می‌گوید؟",
    history: [{ role: "user", content: "سلام" }, { role: "assistant", content: "درود" }],
    textFiles: [{ name: "notes.txt", text: "خط اول\nخط دوم" }],
  });
  assert.match(prompt, /همین سرویس‌دهنده/);
  assert.match(prompt, /مدیر: سلام/);
  assert.match(prompt, /مدل: درود/);
  assert.match(prompt, /پیام تازهٔ مدیر:\nاین فایل چه می‌گوید؟/);
  assert.match(prompt, /notes\.txt/);
  assert.match(prompt, /خط اول\nخط دوم/);
});

test("admin chat diagnostics remove API keys and raw file payloads", () => {
  const apiKey = "sk-ChatSecret_1234567890";
  const diagnostic = safeAdminChatDiagnostic(
    new ProviderError(`upstream failed with ${apiKey}; data:image/png;base64,${"A".repeat(300)}`, 502, "http-502"),
    apiKey,
  );
  assert.ok(diagnostic.includes("upstream failed"));
  assert.ok(!diagnostic.includes(apiKey));
  assert.ok(!diagnostic.includes("A".repeat(180)));
  assert.ok(diagnostic.includes("[محتوای فایل حذف شد]"));
});

test("admin chat requires vision only when image/PDF parts are attached", () => {
  assert.equal(taskNeedsVision("admin-chat", true), true);
  assert.equal(taskNeedsVision("admin-chat", false), false);
});
