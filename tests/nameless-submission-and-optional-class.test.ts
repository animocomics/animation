import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(path, "utf8");

test("manual submission rows can be added without inventing a student identity", () => {
  const uploader = read("components/grading/submission-uploader.tsx");
  assert.doesNotMatch(uploader, /if\s*\(!studentName\.trim\(\)\)/, "an empty name must not stop row creation");
  assert.match(uploader, /studentName: name,\s*studentCode: code/);
  assert.match(uploader, /identitySource: hasIdentity \? "manual" : "pending"/);
  assert.match(uploader, /identityStatus: hasIdentity \? "manual" : "missing"/);
  assert.match(uploader, /افزودن ردیف بی‌نام/);
  assert.match(uploader, /placeholder="نام ثبت نشده"/);
});

test("a blank identity without a file does not block other real papers from the grading queue", () => {
  const wizard = read("components/grading/grading-wizard.tsx");
  assert.match(wizard, /const runnable = draft\.submissions\.filter\(\(submission\) => submission\.files\.length\)/);
  assert.match(wizard, /Boolean\(submission\.studentName\.trim\(\) \|\| submission\.studentCode\.trim\(\)\)/);
});

test("class is optional, can be cleared, and legacy migration does not synthesize a blank class", () => {
  const wizard = read("components/grading/grading-wizard.tsx");
  const migration = read("lib/workspace-migration.ts");
  assert.match(wizard, /classId: undefined,/);
  assert.match(wizard, /کلاس \/ گروه <span className="optional-label">اختیاری<\/span>/);
  assert.match(wizard, /if \(!classId\)[\s\S]*?classId: undefined, className: ""/);
  assert.match(wizard, /detachClassSubmissions\(draft\.submissions\)/);
  assert.match(migration, /if \(!className\)[\s\S]*?classId: undefined, className: ""/);
  assert.doesNotMatch(migration, /کلاس بدون عنوان/);
});

test("the preview keeps an explicit teacher action and visible grading limitations", () => {
  const wizard = read("components/grading/grading-wizard.tsx");
  const importer = read("components/grading/question-source-importer.tsx");
  assert.match(wizard, /تأیید سؤال‌ها و کلید/);
  assert.match(importer, /محدودیت‌های مهمِ همین پیش‌نویس/);
  assert.match(importer, /نمرهٔ خودکار نمی‌گیرد/);
  assert.match(importer, /حدس زده نشده/);
});
