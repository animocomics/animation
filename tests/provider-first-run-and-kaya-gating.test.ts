import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { getProviderConfigOrEmpty } from "../lib/server/provider-config";
import { discoverProviderModels } from "../lib/server/provider-models";
import { ProviderNetworkError } from "../lib/server/provider-network";

/*
 * The three defects behind "I paste a key, press «دریافت مدل‌ها», and it never works".
 *
 * They were reported as one bug and were three: a read route demanded an already-saved configuration,
 * the transport failure swallowed the destination host, and the admin panel showed Kaya-only controls to
 * every operator. Each one is cheap to re-break, so each one is pinned here.
 */

const root = path.resolve(__dirname, "..");

test("reading the provider config does not require one to be saved yet", async () => {
  // The admin's first action is reading a model list with a key that has never been stored. The
  // throwing getter is correct for grading and wrong here, and that mix-up is what produced 502.
  const config = await getProviderConfigOrEmpty();
  assert.ok("provider" in config && "model" in config && "apiKey" in config && "egress" in config);
  assert.equal(typeof config.apiKey, "string");

  const source = fs.readFileSync(path.join(root, "app/api/provider/models/route.ts"), "utf8");
  assert.match(source, /getProviderConfigOrEmpty/);
  assert.doesNotMatch(source, /await getProviderConfig\(\)/);

  const testRoute = fs.readFileSync(path.join(root, "app/api/provider/test/route.ts"), "utf8");
  assert.match(testRoute, /getProviderConfigOrEmpty/);
});

test("a network refusal names the host it could not reach", async () => {
  const original = globalThis.fetch;
  // What a blocked egress actually raises: a socket error with a code, not an HTTP status.
  globalThis.fetch = (async () => {
    const error = new TypeError("fetch failed") as TypeError & { cause?: { code?: string } };
    error.cause = { code: "ECONNRESET" };
    throw error;
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => discoverProviderModels({ provider: "gapgpt", apiKey: "sk-test-123456789012345" }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderNetworkError, "a transport failure must stay a transport failure");
        // Without the host the operator cannot test anything; the message must survive every layer.
        assert.match(error.message, /api\.gapgpt\.ir/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("the model-list route passes the server's message through, without doubling the host", () => {
  const source = fs.readFileSync(path.join(root, "app/api/provider/models/route.ts"), "utf8");
  // The suffix was appended at the route *and* in providerFetch, producing the host twice, and it
  // attached a host to validation errors such as a short key.
  assert.doesNotMatch(source, /مقصد: \$\{/);
  assert.match(source, /error instanceof ProviderError \|\| error instanceof ProviderNetworkError/);
});

test("Kaya-only controls in the admin panel are rendered only when Kaya is selected", () => {
  const source = fs.readFileSync(path.join(root, "components/api-connection.tsx"), "utf8");

  // The egress address is where Kaya traffic leaves from; it means nothing for another provider.
  const egressIndex = source.indexOf('htmlFor="admin-kaya-egress"');
  assert.ok(egressIndex > 0, "the Kaya egress field must still exist");
  const before = source.slice(0, egressIndex);
  const gate = before.lastIndexOf('provider === "kaya"');
  assert.ok(gate > 0, "the Kaya egress field must be gated on the selected provider");
  // The gate has to be the enclosing block, not some earlier closed condition.
  const between = source.slice(gate, egressIndex);
  assert.ok(!/^\s*\)\}\s*$/m.test(between.slice(0, between.indexOf("&& (") + 3)), "the gate must wrap the field");

  // The Kaya route-status card and its watch hint are Kaya's too.
  const kayaUsage = source.indexOf("usage.kaya ? (");
  assert.ok(kayaUsage > 0);
  assert.match(source.slice(Math.max(0, kayaUsage - 60), kayaUsage), /provider === "kaya"/);
  assert.match(source, /\) : provider === "kaya" \? \(/);
});

test("public/_next is stashed outside public/, and only one stash is kept", () => {
  const source = fs.readFileSync(path.join(root, "scripts/stash-public-next.cjs"), "utf8");
  // The old script moved it to public/.static-backup-*, which still sits inside public/ — the next run
  // then found the folder again, silently failed the build, and left a stale .next being served.
  assert.doesNotMatch(source, /path\.join\(root, "public", `\.static-backup-/);
  assert.match(source, /\.static-stash/);
  assert.match(source, /pruneStashes\(\)/);
});
