import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const scenario = JSON.parse(readFileSync(path.join(root, "tools/physics-grading/scenario.json"), "utf8")) as {
  sourcePdf: { path: string; sha256: string };
  paperMaxScore: number;
  selectedMaxScore: number;
  questions: Array<{ id: string; number: number; prompt: string; answer: string; maxScore: number; rubric: Array<{ points: number }> }>;
  students: Array<{ id: string; answers: string[]; expectedScores: number[]; expectedTotal: number }>;
};

test("Physics 3 smoke test is pinned to the official final-exam PDF in main", () => {
  assert.equal(scenario.sourcePdf.path, "14011017po67622866.pdf");
  assert.equal(scenario.sourcePdf.sha256, "841bb72596bb8ff166d43ccff8b26f94ff23fa219b2709b22329b4bb1a9be77b");
  assert.equal(scenario.paperMaxScore, 20);
  assert.deepEqual(scenario.questions.map((question) => question.number), [1, 3, 4, 6, 7, 12, 17, 18]);
  const selectedTotal = scenario.questions.reduce((sum, question) => {
    const rubricTotal = question.rubric.reduce((row, criterion) => row + criterion.points, 0);
    assert.ok(Math.abs(rubricTotal - question.maxScore) < 0.001, `Q${question.number} rubric must equal its printed maximum`);
    return sum + question.maxScore;
  }, 0);
  assert.equal(selectedTotal, scenario.selectedMaxScore);
  assert.equal(selectedTotal, 7.5);
});

test("pinned guide step marks and signed answers for selected calculation questions are preserved", () => {
  const q3 = scenario.questions.find((question) => question.number === 3);
  const q12 = scenario.questions.find((question) => question.number === 12);
  assert.ok(q3 && q12);
  assert.match(q3.answer, /−۱۴۰/);
  assert.deepEqual(q3.rubric.map((criterion) => criterion.points), [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(q12.rubric.map((criterion) => criterion.points), [0.5, 0.25, 0.25]);
  assert.match(scenario.students[0].answers[1], /−140/);
});

test("Q12 synthetic reference follows the pinned 37-degree question data and discloses the guide mismatch", () => {
  const q12 = scenario.questions.find((question) => question.number === 12);
  assert.ok(q12);
  assert.match(q12.prompt, /۳۷°/);
  assert.match(q12.prompt, /sin37°=0\.6/);
  assert.match(q12.answer, /sin30°\/sin37°/);
  assert.match(q12.answer, /0\.5 μm/);
  const firstSample = scenario.students.find((student) => student.id === "physics-sample-correct");
  assert.ok(firstSample);
  assert.match(firstSample.answers[5], /sin30\/sin37/);
  const readme = readFileSync(path.join(root, "tools/physics-grading/README-fa.md"), "utf8");
  assert.match(readme, /صفحهٔ \[P30Konkor\][\s\S]*اصلاحیه[\s\S]*تطبیق داده نشد/);
  const runner = readFileSync(path.join(root, "tools/physics-grading/acceptance.cjs"), "utf8");
  assert.match(runner, /Q12 follows the pinned question's 37-degree and sin\(37\)=0\.6 data/);
  assert.match(runner, /the reported erratum has not been verified against this pinned source/);
});

test("correct, partial and incorrect samples have distinct reference score vectors", () => {
  assert.equal(scenario.students.length, 3);
  assert.deepEqual(scenario.students.map((student) => student.id), [
    "physics-sample-correct",
    "physics-sample-partial",
    "physics-sample-incorrect",
  ]);
  const expected = [
    [0.75, 1, 1.25, 1.25, 0.5, 1, 0.75, 1],
    [0.5, 0, 0.75, 0.75, 0.25, 0, 0.5, 0.25],
    [0, 0, 0, 0, 0, 0, 0, 0],
  ];
  assert.deepEqual(scenario.students.map((student) => student.expectedScores), expected);
  assert.deepEqual(scenario.students.map((student) => student.expectedTotal), [7.5, 3, 0]);
  for (const student of scenario.students) {
    assert.equal(student.answers.length, scenario.questions.length);
    assert.equal(student.expectedScores.length, scenario.questions.length);
    assert.equal(student.expectedScores.reduce((sum, score) => sum + score, 0), student.expectedTotal);
  }
});

test("the live smoke test uses a real Gemini key and actual grade endpoint, never a stand-in", () => {
  const runner = readFileSync(path.join(root, "tools/physics-grading/acceptance.cjs"), "utf8");
  assert.match(runner, /process\.env\.GEMINI_API_KEY/);
  assert.match(runner, /\/api\/grade/);
  assert.match(runner, /\/api\/provider/);
  assert.match(runner, /if \(process\.env\.NOMREH_GRADE_STANDIN\)/);
  assert.match(runner, /NOMREH_GRADE_STANDIN: ""/);
  assert.match(runner, /sourceHash\(pdfPath\)/);
  assert.match(runner, /expectedScores/);
  assert.match(runner, /typeof graded\.score === "number" && Number\.isFinite\(graded\.score\)/);
  assert.match(runner, /actualTotal === null \|\| Math\.abs\(actualTotal - student\.expectedTotal\) > 1e-9/);
  assert.match(runner, /actualMax === null \|\| Math\.abs\(actualMax - scenario\.selectedMaxScore\) > 1e-9/);
  assert.match(runner, /actualIds\.length !== expectedIds\.length/);
  assert.match(runner, /live grading smoke test \(synthetic fixtures\)/);
  assert.match(runner, /not a measurement of accuracy on real answers or handwriting/);
  assert.doesNotMatch(runner, /live grading accuracy sample/);
  const readme = readFileSync(path.join(root, "tools/physics-grading/README-fa.md"), "utf8");
  assert.match(readme, /ارزیابی دقت روی پاسخ‌برگ واقعی دانش‌آموز نیست/);
  const workflow = readFileSync(path.join(root, ".github/workflows/reading-bench.yml"), "utf8");
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /task:[\s\S]*physics-grade/);
  assert.match(workflow, /secrets\.GEMINI_API_KEY/);
  const liveJob = workflow.slice(workflow.indexOf("  physics-grade:"));
  assert.match(liveJob, /github\.event_name == 'workflow_dispatch'.*inputs\.task == 'physics-grade'/);
  assert.doesNotMatch(liveJob, /push:|schedule:/, "the live grade job must never run automatically");
  assert.match(liveJob, /git fetch --depth=1 origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(liveJob, /origin\/main:/, "the test must fetch the source PDF from main");
  assert.match(liveJob, /node tools\/physics-grading\/acceptance\.cjs \\\n\s+--pdf .*\\\n\s+--fixtures/, "the multiline acceptance command must use valid shell continuations");
  assert.match(liveJob, /Create three synthetic answer sheets/);
  assert.match(liveJob, /Run synthetic live smoke test through Gemini and \/api\/grade/);
  assert.match(liveJob, /Publish the redacted smoke-test summary/);
  assert.doesNotMatch(liveJob, /accuracy table|accuracy report/i, "the synthetic run must not be presented as real-answer accuracy");
});
