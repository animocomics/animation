import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

test("grading flushes the final submission and reports save failures before completion", () => {
  const wizard = fs.readFileSync(path.join(root, "components", "grading", "grading-wizard.tsx"), "utf8");
  assert.match(wizard, /submissionUpdates\.set\(submissionId/, "the final batch must retain each worker's result patch");
  assert.match(wizard, /if \(controller\.signal\.aborted\) throw new Error\("تصحیح توسط کاربر لغو شد\."\)/, "a cancelled worker must not leave a submission stuck in processing");
  assert.match(wizard, /const finalSubmissions = processingSubmissions\.map\(/, "the persisted exam must include completed worker updates");
  assert.match(wizard, /const finalWorkspace: WorkspaceData = \{[\s\S]*?exams: exams\.map\(\(exam\) => exam\.id === draft\.id \? finalExam : exam\)/);

  const flush = wizard.indexOf("const persisted = await syncWorkspace(finalWorkspace)");
  const finished = wizard.indexOf("setRunning(false)", flush);
  assert.ok(flush >= 0 && finished > flush, "the wizard must await the server write before declaring the run finished");
  assert.match(wizard, /title: !persisted\.ok \? "تصحیح انجام شد، اما ذخیرهٔ نتیجه ناموفق بود"/);
  assert.match(wizard, /variant: !persisted\.ok \|\| failedCount \? "error" : "success"/);
});
