import assert from "node:assert/strict";
import test from "node:test";
import { shouldShowDemoAccounts } from "../lib/server/login-config";

test("the sample login hint is shown by default and hidden by the documented flag", () => {
  assert.equal(shouldShowDemoAccounts({}), true);
  assert.equal(shouldShowDemoAccounts({ NOMREH_HIDE_DEMO_ACCOUNTS: "1" }), false);
});

test("the previous singular hide flag remains compatible", () => {
  assert.equal(shouldShowDemoAccounts({ NOMREH_HIDE_SAMPLE_ACCOUNT: "1" }), false);
  assert.equal(shouldShowDemoAccounts({ NOMREH_HIDE_DEMO_ACCOUNTS: "0", NOMREH_HIDE_SAMPLE_ACCOUNT: "1" }), false);
});
