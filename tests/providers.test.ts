import assert from "node:assert/strict";
import test from "node:test";
import { buildGradingPrompt, callProvider, ProviderError } from "../lib/server/providers";
import { normalizeImportedQuestions } from "../lib/server/question-import-schema";
import type { GradeApiRequest, ProviderId } from "../lib/types";

const modelResult = {
  detectedStudentName: "سارا محمدی", detectedClassName: "یازدهم تجربی", identityConfidence: 0.94,
  summary: "پاسخ‌ها بررسی شد.", strengths: [], improvements: [], overallConfidence: 0.9, questions: [], flags: [],
};
const files: GradeApiRequest["files"] = [
  { name: "page.png", type: "image/png", data: "cG5nLXRlc3QtZGF0YQ==" },
  { name: "pages.pdf", type: "application/pdf", data: "cGRmLXRlc3QtZGF0YQ==" },
];

async function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init || {})) as typeof fetch;
  try { await run(); } finally { globalThis.fetch = original; }
}

test("OpenAI adapter sends multimodal Responses input, strict schema and parses usage", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-openai");
    const body = JSON.parse(String(init.body));
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.match(body.instructions, /سیاه\/پرشده/);
    const content = body.input[0].content;
    assert.ok(content.some((part: { type: string }) => part.type === "input_image"));
    assert.ok(content.some((part: { type: string }) => part.type === "input_file"));
    return Response.json({ output_text: JSON.stringify(modelResult), usage: { input_tokens: 120, output_tokens: 30 } });
  }, async () => {
    const response = await callProvider({ provider: "openai", model: "gpt-4.1", apiKey: "secret-openai", prompt: "prompt", files });
    assert.equal(response.result.detectedStudentName, "سارا محمدی");
    assert.deepEqual(response.usage, { inputTokens: 120, outputTokens: 30 });
  });
});

test("question import uses a separate strict schema and no-guessing instructions", async () => {
  const extracted = {
    expectedQuestionCount: 1,
    questions: [{ number: 1, type: "short_answer", prompt: "صورت خوانده‌شده", maxScore: 2, answer: "کلید خوانده‌شده", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  };
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init.body));
    assert.equal(body.text.format.name, "nomreh_question_import");
    assert.equal(body.text.format.strict, true);
    assert.match(body.instructions, /expectedQuestionCount.*پیش از questions/);
    assert.equal(body.text.format.schema.required[0], "expectedQuestionCount");
    assert.equal(Object.keys(body.text.format.schema.properties)[0], "expectedQuestionCount");
    assert.deepEqual(body.text.format.schema.properties.expectedQuestionCount.type, ["integer", "null"]);
    assert.equal(body.text.format.schema.properties.questions.type, "array");
    return Response.json({ output_text: JSON.stringify(extracted) });
  }, async () => {
    const response = await callProvider({ provider: "openai", model: "gpt-4.1", apiKey: "secret-openai", prompt: "prompt", files: files.slice(0, 1), task: "question-import" });
    assert.equal(response.result.questions[0].prompt, "صورت خوانده‌شده");
    assert.equal(response.result.expectedQuestionCount, 1);
  });
});

test("a multi-image import may carry an unusable transport batch forward as a visible warning", async () => {
  const invalidBatch = {
    questions: [{ number: 1, type: "unknown", prompt: "", maxScore: 0, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: false, issues: [] }],
    warnings: [],
  };
  await mockFetch((url) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    return Response.json({ output_text: JSON.stringify(invalidBatch) });
  }, async () => {
    const input = { provider: "openai" as const, model: "gpt-4.1", apiKey: "secret-openai", prompt: "batch prompt", files: files.slice(0, 1), task: "question-import" as const };
    const tolerant = await callProvider({ ...input, allowEmptyQuestionBatch: true });
    assert.deepEqual(tolerant.result.questions, []);
    assert.ok(tolerant.result.warnings.some((warning) => warning.includes("دسته‌های دیگر")));
    await assert.rejects(
      callProvider(input),
      (error) => error instanceof ProviderError && error.status === 422,
      "a single-call import remains strict when no other batch can supply questions",
    );
  });
});

test("separate answer-key import uses its strict schema and filled-mark instructions", async () => {
  const extracted = {
    answers: [{ questionNumber: 1, answer: "", selectedOptions: [2], complete: true, issues: [] }],
    warnings: [],
  };
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init.body));
    assert.equal(body.text.format.name, "nomreh_answer_key_import");
    assert.equal(body.text.format.strict, true);
    assert.match(body.instructions, /سیاه یا پر کردن/);
    assert.match(body.instructions, /نه حل‌کننده/);
    assert.equal(body.text.format.schema.properties.answers.type, "array");
    return Response.json({ output_text: JSON.stringify(extracted) });
  }, async () => {
    const response = await callProvider({ provider: "openai", model: "gpt-4.1", apiKey: "secret-openai", prompt: "prompt", files: files.slice(0, 1), task: "answer-key-import" });
    assert.deepEqual(response.result.answers[0].selectedOptions, [2]);
  });
});

test("answer-key import salvages complete rows from truncated JSON and carries an empty batch", async () => {
  const bodies = [
    { output_text: '{"answers":[{"questionNumber":1,"answer":"پاسخ اول","selectedOptions":[],"complete":true,"issues":[]},{"questionNumber":2,"answer":"پاسخ ناقص"', usage: { input_tokens: 20, output_tokens: 10 } },
    { output_text: JSON.stringify({ answers: [], warnings: [] }) },
    { output_text: JSON.stringify({ answers: [], warnings: [] }) },
  ];
  await mockFetch((url) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    return Response.json(bodies.shift());
  }, async () => {
    const input = { provider: "openai" as const, model: "gpt-4.1", apiKey: "secret-openai", prompt: "key batch", files: files.slice(0, 1), task: "answer-key-import" as const };
    const recovered = await callProvider({ ...input, allowEmptyAnswerKeyBatch: true });
    assert.deepEqual(recovered.result.answers.map((answer) => answer.questionNumber), [1]);
    assert.ok(recovered.result.warnings.some((warning) => warning.includes("JSON کلید کامل نبود")));

    const emptyBatch = await callProvider({ ...input, allowEmptyAnswerKeyBatch: true });
    assert.deepEqual(emptyBatch.result.answers, []);
    assert.ok(emptyBatch.result.warnings.some((warning) => warning.includes("دسته‌های دیگر")));

    await assert.rejects(
      callProvider(input),
      (error) => error instanceof ProviderError && error.status === 502,
      "a single empty answer-key call remains a real failure",
    );
  });
});

test("DeepSeek adapter uses its Responses endpoint and accepts image content", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.deepseek.com/responses");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "deepseek-flash");
    assert.ok(!("store" in body));
    return Response.json({ output: [{ content: [{ text: JSON.stringify(modelResult) }] }] });
  }, async () => {
    const response = await callProvider({ provider: "deepseek", model: "deepseek-flash", apiKey: "secret-deepseek", prompt: "prompt", files: files.slice(0, 1) });
    assert.equal(response.result.identityConfidence, 0.94);
  });
});

test("Z.AI GLM adapter uses Chat Completions, native image parts, JSON mode and usage", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.z.ai/api/paas/v4/chat/completions");
    assert.equal(init.method, "POST");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-zai");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "glm-5.3-flash");
    assert.equal(body.stream, false);
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.deepEqual(body.thinking, { type: "enabled", clear_thinking: false });
    assert.equal(body.reasoning_effort, "max");
    assert.equal(body.messages[0].role, "system");
    assert.match(body.messages[0].content, /JSON Schema/);
    const content = body.messages[1].content;
    assert.ok(content.some((part: { type: string }) => part.type === "text"));
    const image = content.find((part: { type: string }) => part.type === "image_url");
    assert.equal(image.image_url.url, "data:image/png;base64,cG5nLXRlc3QtZGF0YQ==");
    assert.ok(!content.some((part: { type: string }) => part.type === "input_file"));
    return Response.json({
      choices: [{ message: { content: JSON.stringify(modelResult) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 140, completion_tokens: 35 },
    });
  }, async () => {
    const response = await callProvider({ provider: "zai", model: "glm-5.3-flash", apiKey: "secret-zai", prompt: "prompt", files: files.slice(0, 1) });
    assert.equal(response.result.detectedStudentName, "سارا محمدی");
    assert.deepEqual(response.usage, { inputTokens: 140, outputTokens: 35 });
  });
});

test("MiniMax adapter uses M3.1 multimodal Chat Completions without unsupported JSON mode", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.minimax.io/v1/chat/completions");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-minimax");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "MiniMax-M3.1-Flash");
    assert.equal(body.reasoning_effort, "max");
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.equal(body.reasoning_split, true);
    assert.equal(body.max_completion_tokens, 32768);
    assert.ok(!("response_format" in body));
    const image = body.messages[1].content.find((part: { type: string }) => part.type === "image_url");
    assert.equal(image.image_url.url, "data:image/png;base64,cG5nLXRlc3QtZGF0YQ==");
    assert.equal(image.image_url.detail, "high");
    return Response.json({
      choices: [{ message: { content: `<think>reasoning</think>\n${JSON.stringify(modelResult)}`, reasoning_content: "reasoning" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 210, completion_tokens: 55 },
    });
  }, async () => {
    const response = await callProvider({ provider: "minimax", model: "MiniMax-M3.1-Flash", apiKey: "secret-minimax", prompt: "prompt", files: files.slice(0, 1) });
    assert.equal(response.result.detectedStudentName, "سارا محمدی");
    assert.deepEqual(response.usage, { inputTokens: 210, outputTokens: 55 });
  });
});

test("Mistral Large 4 adapter uses high reasoning, JSON mode, string image URLs and text chunks", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.mistral.ai/v1/chat/completions");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-mistral");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "mistral-large-4");
    assert.equal(body.reasoning_effort, "high");
    assert.deepEqual(body.response_format, { type: "json_object" });
    const image = body.messages[1].content.find((part: { type: string }) => part.type === "image_url");
    assert.equal(image.image_url, "data:image/png;base64,cG5nLXRlc3QtZGF0YQ==");
    return Response.json({
      choices: [{ message: { content: [{ type: "thinking", thinking: [{ type: "text", text: "reasoning" }] }, { type: "text", text: JSON.stringify(modelResult) }] }, finish_reason: "stop" }],
      usage: { prompt_tokens: 180, completion_tokens: 44 },
    });
  }, async () => {
    const response = await callProvider({ provider: "mistral", model: "mistral-large-4", apiKey: "secret-mistral", prompt: "prompt", files: files.slice(0, 1) });
    assert.equal(response.result.identityConfidence, 0.94);
    assert.deepEqual(response.usage, { inputTokens: 180, outputTokens: 44 });
  });
});

test("Inkling adapter uses official Tinker Messages image blocks, high effort and usage", async () => {
  await mockFetch((url, init) => {
    assert.equal(url, "https://tinker.thinkingmachines.dev/services/tinker-prod/anthropic/api/v1/messages");
    assert.equal((init.headers as Record<string, string>)["x-api-key"], "secret-inkling");
    assert.equal((init.headers as Record<string, string>)["anthropic-version"], "2023-06-01");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "thinkingmachines/Inkling-Small:peft:262144:sampling-nvfp4");
    assert.deepEqual(body.output_config, { effort: "high" });
    assert.match(body.system, /JSON Schema/);
    const image = body.messages[0].content.find((part: { type: string }) => part.type === "image");
    assert.deepEqual(image.source, { type: "base64", media_type: "image/png", data: "cG5nLXRlc3QtZGF0YQ==" });
    return Response.json({
      content: [{ type: "thinking", thinking: "reasoning" }, { type: "text", text: JSON.stringify(modelResult) }],
      stop_reason: "end_turn",
      usage: { input_tokens: 160, output_tokens: 40 },
    });
  }, async () => {
    const response = await callProvider({ provider: "inkling", model: "thinkingmachines/Inkling-Small:peft:262144:sampling-nvfp4", apiKey: "secret-inkling", prompt: "prompt", files: files.slice(0, 1) });
    assert.equal(response.result.detectedStudentName, "سارا محمدی");
    assert.deepEqual(response.usage, { inputTokens: 160, outputTokens: 40 });
  });
});

test("Gemini adapter sends inline PDF/image data and parses fenced JSON", async () => {
  await mockFetch((url, init) => {
    assert.match(url, /gemini-3\.8-flash:generateContent$/);
    assert.equal((init.headers as Record<string, string>)["x-goog-api-key"], "secret-gemini");
    const body = JSON.parse(String(init.body));
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.equal(body.generationConfig.responseSchema, undefined);
    assert.equal(body.generationConfig.responseJsonSchema.additionalProperties, false);
    assert.equal(body.generationConfig.responseJsonSchema.properties.questions.items.properties.evidence.properties.page.type[1], "null");
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: "low" });
    assert.equal(body.contents[0].parts.filter((part: { inline_data?: unknown }) => part.inline_data).length, 2);
    return Response.json({ candidates: [{ content: { parts: [{ text: `\`\`\`json\n${JSON.stringify(modelResult)}\n\`\`\`` }] } }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20 } });
  }, async () => {
    const response = await callProvider({ provider: "gemini", model: "gemini-3.8-flash", apiKey: "secret-gemini", prompt: "prompt", files });
    assert.deepEqual(response.usage, { inputTokens: 80, outputTokens: 20 });
  });
});

test("Gemini legacy model IDs keep a compatible config without Gemini 3 thinking fields", async () => {
  await mockFetch((url, init) => {
    assert.match(url, /gemini-2\.5-flash:generateContent$/);
    const body = JSON.parse(String(init.body));
    // 2.5 uses thinkingBudget (tokens), not the 3.x thinkingLevel — and no media
    // resolution field, which older models reject outright.
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(body.generationConfig.mediaResolution, undefined);
    assert.equal(body.generationConfig.responseJsonSchema.type, "object");
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(modelResult) }] } }] });
  }, async () => {
    await callProvider({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "secret-gemini", prompt: "prompt", files: files.slice(0, 1) });
  });
});

test("GapGPT imports recover JSON wrapped in reasoning tags, prose, and a Markdown fence", async () => {
  const extracted = {
    questions: [{ number: 1, type: "short_answer", prompt: "صورت خوانده‌شده", maxScore: 2, answer: "کلید خوانده‌شده", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  };
  await mockFetch((url, init) => {
    assert.equal(url, "https://api.gapgpt.ir/v1/chat/completions");
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.response_format, { type: "json_object" });
    const content = "<think>reasoning that is not part of the answer</think>\nHere is the requested JSON:\n```json\n" + JSON.stringify(extracted) + "\n```";
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  }, async () => {
    const response = await callProvider({ provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1), task: "question-import" });
    assert.equal(response.result.questions.length, 1);
    assert.equal(response.result.questions[0].answer, "کلید خوانده‌شده");
  });
});

test("a truncated GapGPT import preserves only complete validated question objects", async () => {
  const question = { number: 1, type: "short_answer", prompt: "سؤال کامل", maxScore: 2, answer: "پاسخ کامل", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] };
  const truncated = `{"questions":[${JSON.stringify(question)},{"number":2,"type":"essay","prompt":"بخش ناتمام`;
  await mockFetch(() => Response.json({ choices: [{ message: { content: truncated }, finish_reason: "length" }] }), async () => {
    const response = await callProvider({
      provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1),
      task: "question-import", allowEmptyQuestionBatch: true,
    });
    assert.deepEqual(response.result.questions.map((item) => item.prompt), ["سؤال کامل"]);
    assert.equal(response.result.questions[0].answer, "پاسخ کامل");
    assert.ok(response.result.warnings.some((warning) => warning.includes("finish_reason=length") && warning.includes("1 سؤال")));
    assert.ok(response.result.warnings.some((warning) => warning.includes("ناقص یا خراب کنار گذاشته شد")));
  });
});

test("a truncated import keeps the early total count and warns about questions missing from the draft", async () => {
  const question = { number: 1, type: "short_answer", prompt: "سؤال کامل", maxScore: 2, answer: "پاسخ کامل", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] };
  // The count comes first so it survives even when generation stops in the middle of questions.
  const truncated = `{"expectedQuestionCount":3,"questions":[${JSON.stringify(question)},{"number":2,"type":"essay","prompt":"بخش ناتمام`;
  await mockFetch(() => Response.json({ choices: [{ message: { content: truncated }, finish_reason: "length" }] }), async () => {
    const response = await callProvider({
      provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1),
      task: "question-import",
    });
    assert.equal(response.result.expectedQuestionCount, 3);
    assert.deepEqual(response.result.questions.map((item) => item.prompt), ["سؤال کامل"]);
    const draft = normalizeImportedQuestions(response.result);
    assert.ok(draft.warnings.some((warning) => warning.includes("3 سؤال") && warning.includes("2 سؤال")));
  });
});

test("malformed imports recover adjacent complete question objects when a comma is missing", async () => {
  const questions = [1, 2].map((number) => ({
    number, type: "short_answer", prompt: `سؤال ${number}`, maxScore: 1, answer: `پاسخ ${number}`,
    options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [],
  }));
  const content = `{"questions":[${JSON.stringify(questions[0])}${JSON.stringify(questions[1])}],"warnings":[]}`;
  await mockFetch(() => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] }), async () => {
    const response = await callProvider({
      provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1),
      task: "question-import", allowEmptyQuestionBatch: true,
    });
    assert.deepEqual(response.result.questions.map((item) => item.prompt), ["سؤال 1", "سؤال 2"]);
    assert.ok(response.result.warnings.some((warning) => warning.includes("2 سؤال کامل")));
  });
});

test("malformed imports never extract a fake questions array from a JSON string", async () => {
  const fakeEnvelope = JSON.stringify(JSON.stringify({
    questions: [{ number: 1, type: "short_answer", prompt: "ساختگی", maxScore: 2, answer: "ساختگی", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  }));
  const truncated = `{"note":${fakeEnvelope}`;
  await mockFetch(() => Response.json({ choices: [{ message: { content: truncated }, finish_reason: "length" }] }), async () => {
    const tolerant = await callProvider({
      provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1),
      task: "question-import", allowEmptyQuestionBatch: true,
    });
    assert.deepEqual(tolerant.result.questions, []);
    assert.ok(tolerant.result.warnings.some((warning) => warning.includes("هیچ سؤالی از این دسته حدس زده نشد")));
    await assert.rejects(
      callProvider({ provider: "gapgpt", model: "gemini-2.5-flash", apiKey: "secret-gapgpt", prompt: "prompt", files: files.slice(0, 1), task: "question-import" }),
      (error) => error instanceof ProviderError && error.reason === "invalid-json",
    );
  });
});

test("provider errors and malformed model output never become grades", async () => {
  for (const [provider, payload] of [["openai", { error: { message: "bad key" } }], ["gemini", { candidates: [{ content: { parts: [{ text: "not-json" }] } }] }], ["zai", { choices: [{ message: { content: "not-json" } }] }], ["minimax", { choices: [{ message: { content: "not-json" } }] }], ["mistral", { choices: [{ message: { content: "not-json" } }] }], ["inkling", { content: [{ type: "text", text: "not-json" }] }]] as Array<[ProviderId, unknown]>) {
    await mockFetch(() => Response.json(payload, { status: provider === "openai" ? 401 : 200 }), async () => {
      await assert.rejects(callProvider({ provider, model: "test", apiKey: "bad", prompt: "prompt", files: files.slice(0, 1) }), ProviderError);
    });
  }
});

test("anonymous prompt excludes roster identity while non-anonymous mode labels it for matching only", () => {
  const request: GradeApiRequest = {
    examId: "exam_1",
    exam: { title: "آزمون", subject: "زیست", passScore: 10, settings: { gradingMode: "fast", reviewThreshold: 0.8, anonymize: true, requireApproval: true, instructions: "" }, questions: [{ id: "q1", number: 1, type: "short_answer", prompt: "سؤال", maxScore: 2, answer: "پاسخ", options: [], acceptedAnswers: [], partialCredit: true, errorCarriedForward: false, rubric: [] }] },
    student: { name: "نام محرمانه دانش‌آموز", code: "123" }, files: files.slice(0, 1),
  };
  assert.ok(!buildGradingPrompt(request).includes("نام محرمانه دانش‌آموز"));
  request.exam.settings.anonymize = false;
  const visible = buildGradingPrompt(request);
  assert.ok(visible.includes("نام محرمانه دانش‌آموز"));
  assert.match(visible, /فقط برای تطبیق/);
});
