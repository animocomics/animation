import assert from "node:assert/strict";
import test from "node:test";
import { migrateLegacyExams } from "../lib/workspace-migration";
import type { Exam } from "../lib/types";

function legacyExam(patch: Partial<Exam> = {}): Exam {
  return {
    id: "exam_1",
    title: "آزمون",
    code: "BIO-1",
    subject: "زیست",
    className: "",
    date: "2026-01-01",
    passScore: 10,
    duration: 60,
    status: "draft",
    questions: [],
    settings: { gradingMode: "fast", reviewThreshold: 0.8, anonymize: true, requireApproval: true, instructions: "" },
    submissions: [{ id: "submission_1", studentName: "", studentCode: "", files: [], status: "uploaded", audit: [] }],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...patch,
  };
}

test("legacy exams without a class stay genuinely unclassed and keep their submission rows", () => {
  const source = legacyExam({ classId: "stale-class-id" });
  const migrated = migrateLegacyExams([source], "2026-11-05T00:00:00.000Z");
  assert.equal(migrated.classes.length, 0, "migration must not invent a class with an empty name");
  assert.equal(migrated.exams[0].classId, undefined, "a stale id must not create a hidden class association");
  assert.equal(migrated.exams[0].className, "");
  assert.equal(migrated.exams[0].submissions.length, 1, "the paper row is preserved even when its identity is blank");
  assert.equal(migrated.exams[0].submissions[0].studentName, "");
});

test("legacy exams with a real class name still migrate their named students", () => {
  const migrated = migrateLegacyExams([legacyExam({ className: " یازدهم تجربی ", submissions: [
    { id: "submission_2", studentName: "سارا محمدی", studentCode: "۱۲۳", files: [], status: "uploaded", audit: [] },
  ] })], "2026-11-05T00:00:00.000Z");
  assert.equal(migrated.classes.length, 1);
  assert.equal(migrated.classes[0].name, "یازدهم تجربی");
  assert.equal(migrated.classes[0].students[0].name, "سارا محمدی");
  assert.equal(migrated.exams[0].classId, migrated.classes[0].id);
});
