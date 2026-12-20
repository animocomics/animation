import assert from "node:assert/strict";
import test from "node:test";
import { fileIndexForEvidence } from "../lib/file-preview-mapping";

const image = { type: "image/jpeg" };
const pdf = { type: "application/pdf" };

test("a PDF evidence page selects the PDF, not an upload with the same numeric index", () => {
  assert.equal(fileIndexForEvidence([pdf, image], 2), 0);
  assert.equal(fileIndexForEvidence([pdf], 4), 0);
});

test("legacy image-only evidence follows upload page order", () => {
  assert.equal(fileIndexForEvidence([image, image, image], 2), 1);
  assert.equal(fileIndexForEvidence([image], 9), 0);
});

test("explicit source-file evidence selects the exact uploaded file", () => {
  assert.equal(fileIndexForEvidence([image, pdf, image], 5, 2), 1);
  assert.equal(fileIndexForEvidence([image, pdf], 1, 99), 1, "untrusted indices are bounded to the available files");
  assert.equal(fileIndexForEvidence([], 1, 1), 0);
});
