import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(path, "utf8");

test("OCR training stays out of the user-facing grading flow", () => {
  const wizard = read("components/grading/grading-wizard.tsx");
  const gradeRoute = read("app/api/grade/route.ts");
  const workflow = read(".github/workflows/train-mixed-persian-ocr.yml");

  assert.match(wizard, /<SubmissionUploader submissions=\{draft\.submissions\}/);
  assert.doesNotMatch(wizard, /ExperimentalLineOcrPanel|experimental-line-ocr|OCR خطی آزمایشی/);
  assert.match(gradeRoute, /prepareGradingAttachments\(input\.files/);
  assert.match(gradeRoute, /callProvider\(/);
  assert.doesNotMatch(gradeRoute, /persian_mixed_crnn|onnxruntime-web|fetch_hf_datasets/);
  assert.match(workflow, /Validate the internal model bundle without exposing it in the app/);
  assert.doesNotMatch(workflow, /prepare-ocr-web-assets/, "the model is not exposed as a browser download");
});
