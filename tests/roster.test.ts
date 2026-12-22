import assert from "node:assert/strict";
import test from "node:test";
import { applyIdentityMatch, detachClassSubmissions, findRosterSubmission, matchStudentIdentity, parseRosterCsv, populateRosterSubmissions } from "../lib/roster";
import type { Exam, GradingResult, SchoolClass, Submission } from "../lib/types";

const schoolClass: SchoolClass = {
  id: "class_1", name: "یازدهم تجربی · گروه الف", grade: "یازدهم", subject: "زیست", academicYear: "۱۴۰۵",
  students: [
    { id: "student_1", name: "سارا محمدی", code: "۹۸۱۲۴", active: true },
    { id: "student_2", name: "علی رضایی", code: "۹۸۱۲۵", active: true },
  ],
  createdAt: "2026-01-01", updatedAt: "2026-01-01",
};

function identity(name: string, className = "یازدهم تجربی", confidence = 0.95, code = "") {
  return { detectedStudentName: name, detectedStudentCode: code, detectedClassName: className, identityConfidence: confidence };
}

function result(name: string): GradingResult {
  return {
    ...identity(name), detectedSchoolName: "", detectedTeacherName: "", detectedExamTitle: "", detectedSubject: "", detectedExamDate: "",
    totalScore: 15, maxScore: 20, percentage: 75, overallConfidence: 0.9,
    summary: "", strengths: [], improvements: [], questions: [], flags: [], provider: "openai", model: "test",
    gradedAt: "2026-01-01", verification: "not_requested", usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function submission(patch: Partial<Submission> = {}): Submission {
  return { id: "submission_1", studentName: "", studentCode: "", files: [], status: "processing", audit: [], ...patch };
}

test("exact Persian identity matching fills canonical roster name and code", () => {
  const match = matchStudentIdentity(identity("سارا  محمدی"), schoolClass);
  assert.equal(match.status, "matched");
  assert.equal(match.student?.id, "student_1");
  const updated = applyIdentityMatch(submission(), result("سارا محمدی"), schoolClass);
  assert.equal(updated.studentCode, "۹۸۱۲۴");
  assert.equal(updated.studentId, "student_1");
  assert.equal(updated.status, "graded");
});

test("without a selected class, a blank identity stays missing and a visible identity is never assigned a synthetic student", () => {
  const blank = applyIdentityMatch(submission({ files: [{ id: "file_1", storedId: "file_1", name: "scan.png", type: "image/png", size: 100 }] }), result(""), undefined);
  assert.equal(blank.studentId, undefined);
  assert.equal(blank.studentName, "");
  assert.equal(blank.studentCode, "");
  assert.equal(blank.identityStatus, "missing");
  assert.equal(blank.status, "needs_review");
  assert.equal(blank.result?.totalScore, 15, "lack of a class must not remove or change the paper's grading result");

  const named = applyIdentityMatch(submission({ files: [{ id: "file_2", storedId: "file_2", name: "named.png", type: "image/png", size: 100 }] }), result("سارا محمدی"), undefined);
  assert.equal(named.studentId, undefined);
  assert.equal(named.studentName, "سارا محمدی", "only the name actually read from the paper is preserved");
  assert.equal(named.identityStatus, "unmatched", "a readable name is not a roster match when no class exists");

  const manuallyNamed = submission({
    studentName: "علی دستی",
    studentCode: "۱۲۳",
    identitySource: "manual",
    identityStatus: "manual",
    files: [{ id: "file_4", storedId: "file_4", name: "manual.png", type: "image/png", size: 100 }],
  });
  const conflictingRead = applyIdentityMatch(manuallyNamed, { ...result("سارا خوانده‌شده"), detectedStudentCode: "۴۵۶" }, undefined);
  assert.equal(conflictingRead.studentName, "علی دستی", "an AI read must not replace the teacher's explicit identity");
  assert.equal(conflictingRead.studentCode, "۱۲۳");
  assert.equal(conflictingRead.identityStatus, "ambiguous");
  assert.match(conflictingRead.identityMessage ?? "", /با متن خوانده‌شده/);
});

test("clearing a class removes only empty roster placeholders and preserves real sheets and results", () => {
  const file = { id: "file_3", storedId: "file_3", name: "paper.png", type: "image/png", size: 100 };
  const paper = submission({
    id: "paper",
    studentId: "student_1",
    studentName: "سارا محمدی",
    studentCode: "۹۸۱۲۴",
    identitySource: "manual",
    identityStatus: "manual",
    files: [file],
    status: "uploaded",
  });
  const graded = submission({
    id: "graded",
    studentId: "student_2",
    studentName: "علی رضایی",
    studentCode: "۹۸۱۲۵",
    identitySource: "ai",
    identityStatus: "matched",
    files: [file],
    status: "graded",
    result: result("علی رضایی"),
  });
  const placeholder = submission({
    id: "placeholder",
    studentId: "student_3",
    studentName: "نگار احمدی",
    studentCode: "۹۸۱۲۶",
    identitySource: "roster",
    identityStatus: "missing",
  });
  const detached = detachClassSubmissions([paper, graded, placeholder]);
  assert.deepEqual(detached.map((item) => item.id), ["paper", "graded"]);
  assert.equal(detached[0].files[0].storedId, "file_3");
  assert.equal(detached[0].studentName, "سارا محمدی");
  assert.equal(detached[0].studentId, undefined);
  assert.equal(detached[1].result?.totalScore, 15);
  assert.equal(detached[1].studentName, "علی رضایی");
  assert.equal(detached[1].studentId, undefined);
  assert.equal(detached[1].identityStatus, "unmatched");
});

test("a visibly written student code matches Persian and English digits conservatively", () => {
  const match = matchStudentIdentity(identity("سارا محمدی", "یازدهم", 0.95, "98124"), schoolClass);
  assert.equal(match.status, "matched");
  assert.equal(match.student?.id, "student_1");
  const updated = applyIdentityMatch(submission(), { ...result("سارا محمدی"), detectedStudentCode: "۹۸۱۲۴" }, schoolClass);
  assert.equal(updated.studentId, "student_1");
  assert.equal(updated.studentCode, "۹۸۱۲۴");
});

test("missing, duplicate, or contradictory identity data requires review", () => {
  assert.equal(matchStudentIdentity(identity(""), schoolClass).status, "missing");
  const duplicateCode = { ...schoolClass, students: [...schoolClass.students, { id: "student_3", name: "نگار احمدی", code: "98124", active: true }] };
  assert.equal(matchStudentIdentity(identity("", "یازدهم", 0.95, "۹۸۱۲۴"), duplicateCode).status, "ambiguous");
  const conflict = matchStudentIdentity(identity("علی رضایی", "یازدهم", 0.95, "۹۸۱۲۴"), schoolClass);
  assert.equal(conflict.status, "ambiguous");
  assert.equal(conflict.student, undefined);
  const conflictUpdate = applyIdentityMatch(submission(), { ...result("علی رضایی"), detectedStudentCode: "۹۸۱۲۴" }, schoolClass);
  assert.equal(conflictUpdate.status, "needs_review");
  assert.equal(conflictUpdate.studentId, undefined);
  assert.ok(conflictUpdate.result?.flags.some((flag) => flag.id === "identity-submission_1" && flag.type === "ambiguous"));
  const unknownCode = matchStudentIdentity(identity("سارا محمدی", "یازدهم", 0.95, "00000"), schoolClass);
  assert.equal(unknownCode.status, "ambiguous");
  assert.equal(unknownCode.student, undefined);
});

test("a fuzzy name is not an automatic identity assignment", () => {
  const match = matchStudentIdentity(identity("سارا محمدي نژاد"), schoolClass);
  assert.equal(match.status, "unmatched");
  assert.equal(match.student, undefined);
});

test("an unreadable paper does not retain a provisional roster identity", () => {
  const updated = applyIdentityMatch(
    submission({ studentId: "student_1", studentName: "سارا محمدی", studentCode: "۹۸۱۲۴", identityStatus: "missing", identitySource: "roster" }),
    result(""),
    schoolClass,
  );
  assert.equal(updated.identityStatus, "missing");
  assert.equal(updated.status, "needs_review");
  assert.equal(updated.studentId, undefined);
  assert.equal(updated.studentName, "");
  assert.equal(updated.studentCode, "");
});

test("a teacher-selected class student stays assigned when the name on their paper is unreadable", () => {
  const selected = submission({
    studentId: "student_1",
    studentName: "سارا محمدی",
    studentCode: "۹۸۱۲۴",
    identitySource: "manual",
    identityStatus: "manual",
  });
  const updated = applyIdentityMatch(selected, result(""), schoolClass);
  assert.equal(updated.studentId, "student_1");
  assert.equal(updated.studentName, "سارا محمدی");
  assert.equal(updated.studentCode, "۹۸۱۲۴");
  assert.equal(updated.identityStatus, "missing", "OCR uncertainty is still surfaced for review");
  assert.equal(updated.status, "needs_review");
});

test("a contradictory class label blocks otherwise exact automatic matching", () => {
  const match = matchStudentIdentity(identity("سارا محمدی", "دهم ریاضی"), schoolClass);
  assert.equal(match.status, "ambiguous");
  assert.equal(match.student, undefined);
});

test("duplicate roster names and low-confidence reads are never silently assigned", () => {
  const duplicates = { ...schoolClass, students: [...schoolClass.students, { id: "student_3", name: "سارا محمدی", code: "۹۸۱۲۶", active: true }] };
  assert.equal(matchStudentIdentity(identity("سارا محمدی"), duplicates).status, "ambiguous");
  assert.equal(matchStudentIdentity(identity("سارا محمدی", "یازدهم", 0.4), schoolClass).status, "ambiguous");
});

test("an AI name conflicting with a previous assignment requires teacher review", () => {
  const updated = applyIdentityMatch(submission({ studentId: "student_2", studentName: "علی رضایی", studentCode: "۹۸۱۲۵" }), result("سارا محمدی"), schoolClass);
  assert.equal(updated.status, "needs_review");
  assert.equal(updated.identityStatus, "ambiguous");
  assert.equal(updated.studentId, "student_2");
  assert.equal(updated.studentName, "علی رضایی");
  assert.equal(updated.studentCode, "۹۸۱۲۵");
});

test("a class mismatch never silently removes an existing roster assignment", () => {
  const updated = applyIdentityMatch(
    submission({ studentId: "student_1", studentName: "سارا محمدی", studentCode: "۹۸۱۲۴" }),
    { ...result("سارا محمدی"), detectedClassName: "دهم ریاضی" },
    schoolClass,
  );
  assert.equal(updated.identityStatus, "ambiguous");
  assert.equal(updated.status, "needs_review");
  assert.equal(updated.studentId, "student_1");
  assert.equal(updated.studentCode, "۹۸۱۲۴");
});

test("roster population preserves results and creates visible missing rows", () => {
  const exam: Exam = {
    id: "exam_1", title: "آزمون", code: "BIO-1", subject: "زیست", classId: "class_1", className: schoolClass.name,
    date: "2026-01-01", passScore: 10, duration: 60, status: "ready", questions: [],
    settings: { gradingMode: "fast", reviewThreshold: 0.8, anonymize: true, requireApproval: true, instructions: "" },
    createdAt: "2026-01-01", updatedAt: "2026-01-01",
    submissions: [submission({ studentId: "student_1", studentName: "سارا محمدی", studentCode: "۹۸۱۲۴", status: "graded", result: result("سارا محمدی") })],
  };
  const rows = populateRosterSubmissions(exam, schoolClass);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.studentId === "student_1")?.result?.totalScore, 15);
  const missing = rows.find((row) => row.studentId === "student_2");
  assert.equal(missing?.identityStatus, "missing");
  assert.equal(missing?.files.length, 0);
});

test("individual class uploads resolve one student's roster row and reject duplicate matches", () => {
  const assigned = submission({ studentId: "student_1", studentName: "سارا محمدی", studentCode: "۹۸۱۲۴" });
  const exact = findRosterSubmission([assigned], schoolClass.students[0]);
  assert.equal(exact.status, "matched");
  if (exact.status === "matched") assert.equal(exact.submission.id, assigned.id);

  const duplicate = findRosterSubmission([assigned, { ...assigned, id: "submission_duplicate" }], schoolClass.students[0]);
  assert.equal(duplicate.status, "ambiguous", "never silently pick one of multiple rows for the same roster student");

  const conflictingCode = submission({ studentName: "سارا محمدی", studentCode: "۰۰۰۰۰" });
  assert.equal(findRosterSubmission([conflictingCode], schoolClass.students[0]).status, "missing", "a different printed student code blocks name-only assignment");
});

test("CSV roster import supports Persian headers, quoted delimiters and duplicates", () => {
  const rows = parseRosterCsv("\uFEFFنام و نام خانوادگی,کد دانش‌آموزی\r\n\"احمدی، سارا\",۱۲۳\r\nعلی رضایی,۱۲۴\r\nعلی رضایی,۱۲۴\r\n");
  assert.deepEqual(rows, [{ name: "احمدی، سارا", code: "۱۲۳" }, { name: "علی رضایی", code: "۱۲۴" }]);
});
