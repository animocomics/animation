import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("the next Windows EXE uses the requested admin default and migrates the prior EXE default", () => {
  const launcher = read("tools/platform-exe/platform.cjs");
  const proof = read("tools/platform-exe/prove.cjs");
  const releaseNotes = read(".github/workflows/platform-exe.yml");

  assert.match(launcher, /const VERSION = "1\.0\.1"/);
  assert.match(launcher, /NOMREH_ADMIN_PASSWORD = process\.env\.NOMREH_ADMIN_PASSWORD \|\| "123456789"/);
  assert.match(launcher, /NOMREH_ADMIN_MIGRATE_FROM_PASSWORD.*"Admin@1405"/);
  assert.match(proof, /login\("admin", "123456789"\)/);
  assert.match(releaseNotes, /ورود مدیر: admin \/ 123456789/);
  assert.match(releaseNotes, /app-1\.0\.1/);
});

test("admin test-only and failed-save actions explain why the app remains unconfigured", () => {
  const source = read("components/api-connection.tsx");
  assert.match(source, /«آزمایش اتصال» فقط کلید را می‌آزماید و آن را ذخیره نمی‌کند/);
  assert.match(source, /کلید ذخیره نشد؛ تا موفق‌شدن آزمون، اتصال فعال نمی‌شود/);
  assert.match(source, /«آزمایش و ذخیرهٔ امن»/);
});
