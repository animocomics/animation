import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("the next Windows EXE seeds the same three account names and roles as the server", () => {
  const launcher = read("tools/platform-exe/platform.cjs");
  const proof = read("tools/platform-exe/prove.cjs");
  const releaseNotes = read(".github/workflows/platform-exe.yml");
  const db = read("lib/server/db.ts");
  const accounts = read("lib/server/default-accounts.ts");

  assert.match(launcher, /const VERSION = "1\.0\.2"/);
  assert.match(launcher, /NOMREH_ADMIN_PASSWORD = process\.env\.NOMREH_ADMIN_PASSWORD \|\| "123456789"/);
  assert.match(launcher, /NOMREH_TEACHER_USERNAME = process\.env\.NOMREH_TEACHER_USERNAME \|\| "teacher"/);
  assert.match(launcher, /NOMREH_KNOWLEDGE_USERNAME = process\.env\.NOMREH_KNOWLEDGE_USERNAME[^\n]*"knowledge"/);
  assert.match(launcher, /NOMREH_MIGRATE_LEGACY_KNOWLEDGE_TEACHER = "1"/);
  assert.match(accounts, /seedDefaultAccounts\(/);
  assert.match(db, /NOMREH_KNOWLEDGE_USERNAME.*"knowledge"/);
  assert.match(db, /role: "knowledge" as const/);
  assert.match(db, /role: "teacher"/);
  assert.match(db, /role: "admin"/);
  assert.match(proof, /login\("admin", "123456789"\)/);
  assert.match(proof, /login\("teacher", "123456789"\)/);
  assert.match(proof, /login\("knowledge", "123456789"\)/);
  assert.match(proof, /loginForm\("teacher", "123456789"\)/);
  assert.match(proof, /loginForm\("knowledge", "123456789"\)/);
  assert.match(proof, /loginForm\("admin", "123456789"\)/);
  assert.match(proof, /role === "knowledge"/);
  assert.match(proof, /admin can open the same knowledge base/);
  assert.match(proof, /admin can call the knowledge-base match API/);
  assert.match(proof, /knowledge account cannot enter teacher workspaces/);
  assert.match(proof, /teacher is denied the knowledge-base API/);
  assert.match(releaseNotes, /پایگاه دانش: knowledge \/ 123456789/);
  assert.match(releaseNotes, /app-1\.0\.2/);
});

test("publishing the verified public EXE can be explicitly requested by a marked current-branch push", () => {
  const workflow = read(".github/workflows/platform-exe.yml");
  assert.match(workflow, /github\.event_name == 'push' && contains\(github\.event\.head_commit\.message, '\[publish-platform-release\]'\)/);
});

test("a replacement EXE cannot reuse an old extraction with the same semantic version", () => {
  const launcher = read("tools/platform-exe/platform.cjs");
  const proof = read("tools/platform-exe/prove.cjs");

  assert.match(launcher, /function payloadFingerprint\(\)/);
  assert.match(launcher, /createHash\("sha256"\)/);
  assert.match(launcher, /app-\$\{VERSION\}-\$\{fingerprint\.slice\(0, 16\)\}/);
  assert.match(launcher, /readFileSync\(marker, "utf8"\)\.trim\(\) === fingerprint/);
  assert.match(proof, /stale same-version app was reused/);
  assert.match(proof, /runs the new embedded build instead of a stale same-version extraction/);
});

test("admin test-only and failed-save actions explain why the app remains unconfigured", () => {
  const source = read("components/api-connection.tsx");
  assert.match(source, /«آزمایش اتصال» یک تصویر کوچک را با همین مدل و مسیر خواندن برگه می‌فرستد، اما چیزی ذخیره نمی‌کند/);
  assert.match(source, /تنظیم تازه با موفقیت تأیید و فعال نشد/);
  assert.match(source, /«آزمایش و ذخیرهٔ امن»/);
});
