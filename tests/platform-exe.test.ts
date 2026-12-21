import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const root = path.resolve(__dirname, "..");

test("Windows executable builder refuses to label a Linux binary as an EXE", { skip: process.platform === "win32" }, () => {
  const build = path.join(root, "tools", "platform-exe", "build.cjs");
  const result = spawnSync(process.execPath, [build], { cwd: root, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be built on Windows/);
  assert.doesNotMatch(result.stdout, /building the platform/i);
});
