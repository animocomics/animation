import assert from "node:assert/strict";
import test from "node:test";
import { canUseKnowledge, canUseWorkspace, landingPathForRole } from "../lib/server/role-access";

test("the three seeded roles have separate, least-privilege destinations", () => {
  assert.equal(canUseWorkspace("teacher"), true);
  assert.equal(canUseWorkspace("knowledge"), false);
  assert.equal(canUseWorkspace("admin"), false);

  assert.equal(canUseKnowledge("teacher"), false);
  assert.equal(canUseKnowledge("knowledge"), true);
  assert.equal(canUseKnowledge("admin"), true);

  assert.equal(landingPathForRole("admin"), "/admin");
  assert.equal(landingPathForRole("teacher"), "/");
  assert.equal(landingPathForRole("knowledge"), "/knowledge");
});
