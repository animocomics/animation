import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("Android keeps the gzip server archive under a neutral AAPT2-safe asset name", () => {
  const packer = read("tools/android/package-runtime.cjs");
  const proof = read("tools/android/prove.cjs");
  const gradle = read("android/app/build.gradle");
  const runtime = read("android/app/src/main/java/ir/nomreh/app/LocalNodeRuntime.java");
  const workflow = read(".github/workflows/android-apk.yml");

  assert.match(packer, /const ASSET = .*nomreh-server\.payload/);
  assert.match(packer, /fs\.rmSync\(LEGACY_ASSET/);
  assert.match(proof, /assets\/nomreh-server\.payload/);
  assert.match(gradle, /noCompress 'payload'/);
  assert.match(runtime, /getAssets\(\)\.open\("nomreh-server\.payload"\)/);
  assert.match(runtime, /firstByte == 0x1f && secondByte == 0x8b/);
  assert.match(workflow, /assets\/nomreh-server\.payload/);
  assert.match(packer, /const LEGACY_ASSET = .*nomreh-server\.tar\.gz/);
  assert.doesNotMatch(runtime, /nomreh-server\.tar\.gz/);

  assert.match(packer, /function assertPdfRuntime\(stage\)/);
  assert.match(packer, /assertPdfRuntime\(STAGE\)/);
  for (const asset of ["pdf.worker.mjs", "Adobe-GB1-UCS2.bcmap", "pdfium.esm.js", "pdfium.esm.wasm", "THIRD_PARTY_NOTICES.md"]) {
    assert.ok(packer.includes(asset), `APK packaging must require ${asset}`);
    assert.ok(proof.includes(asset), `APK proof must inspect ${asset} in the embedded server tar`);
  }
  assert.match(workflow, /NOMREH_PDF_RENDER_ENGINE: pdfium/);
});
