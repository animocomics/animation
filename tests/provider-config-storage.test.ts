import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

test("a saved provider setting is only reported active when the teacher read path can decrypt it", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "nomreh-provider-config-"));
  const previousDirectory = process.env.NOMREH_DATA_DIR;
  const previousSecret = process.env.NOMREH_SECRET_KEY;
  process.env.NOMREH_DATA_DIR = directory;
  process.env.NOMREH_SECRET_KEY = "provider-config-storage-roundtrip-test-key";

  try {
    const { getDb } = await import("../lib/server/db");
    const { getProviderConfig, getProviderStatus, saveProviderConfig } = await import("../lib/server/provider-config");
    const db = getDb();
    const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as { id?: string } | undefined;
    assert.ok(admin?.id, "the local test database must seed an admin user");

    const status = await saveProviderConfig({
      provider: "openai",
      model: "gpt-4o",
      apiKey: "sk-test-provider-config-roundtrip-1234567890",
    }, admin.id);
    assert.equal(status.configured, true, "save must verify the persisted encrypted row before returning success");

    const readable = await getProviderConfig();
    assert.equal(readable.provider, "openai");
    assert.equal(readable.model, "gpt-4o");
    assert.equal(readable.apiKey, "sk-test-provider-config-roundtrip-1234567890");

    db.prepare("UPDATE provider_settings SET encrypted_api_key = ? WHERE id = 1").run("not-a-valid-ciphertext");
    const unreadableStatus = await getProviderStatus(true);
    assert.equal(unreadableStatus.configured, false, "a ciphertext row alone must not look like an active connection");
    assert.equal(unreadableStatus.keyHint, undefined, "do not show a key hint for a secret this runtime cannot read");
    await assert.rejects(() => getProviderConfig(), /رمزگشایی نشد/);
  } finally {
    if (previousDirectory === undefined) delete process.env.NOMREH_DATA_DIR;
    else process.env.NOMREH_DATA_DIR = previousDirectory;
    if (previousSecret === undefined) delete process.env.NOMREH_SECRET_KEY;
    else process.env.NOMREH_SECRET_KEY = previousSecret;
    rmSync(directory, { recursive: true, force: true });
  }
});
