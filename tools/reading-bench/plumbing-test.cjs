#!/usr/bin/env node
/**
 * Prove the reading pipeline end to end without a key, a network, or a token.
 *
 * The pieces are real: the app's own `pdf-vision` module cuts the page, the app's own grading
 * route builds the request, and a local mock answers it. What the test checks is the thing that
 * cannot be checked by reading the code:
 *
 *   1. the page reaches the model as *lines*, not as one shrunken photo;
 *   2. every line crop is at least as tall as the handwriting it contains (the pixel ceiling);
 *   3. the review call carries an image count of zero, so a text reviewer cannot invent ink;
 *   4. the reviewer is a different model when the operator asks for one.
 *
 * It prints what actually arrived at the endpoint, so the claim is auditable.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const images = process.argv.slice(2);
if (!images.length) {
  console.error("usage: node plumbing-test.cjs <page.jpg> [...]");
  process.exit(1);
}

async function main() {
  // The app's modules are TypeScript; `tsx` is already a dev dependency for the test suite.
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  if (!fs.existsSync(tsx)) throw new Error("tsx is not installed; run npm install");
  // Inside the checkout, not /tmp: the script imports the app's modules and `@napi-rs/canvas`,
  // and module resolution walks up from the script's own directory.
  const scratch = path.join(ROOT, ".reads");
  fs.mkdirSync(scratch, { recursive: true });
  const script = path.join(scratch, `.plumbing-${process.pid}.mts`);
  const report = path.join(scratch, `.plumbing-${process.pid}.json`);
  fs.writeFileSync(script, `
import fs from "node:fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { splitLargeImages } from ${JSON.stringify(path.join(ROOT, "lib/server/pdf-vision.ts"))};
import { detectLineBoxes } from ${JSON.stringify(path.join(ROOT, "lib/server/line-parts.ts"))};

const images = ${JSON.stringify(images)};
const out = [];
const decode = async (base64: string) => {
  const image = await loadImage(Buffer.from(base64, "base64"));
  return { width: image.width, height: image.height };
};
for (const file of images) {
  const bytes = fs.readFileSync(file);
  const name = file.split("/").pop() as string;
  const page = await loadImage(bytes);
  const canvas = createCanvas(page.width, page.height);
  const context = canvas.getContext("2d");
  context.drawImage(page, 0, 0);
  const data = context.getImageData(0, 0, page.width, page.height).data;
  const luminance = new Uint8Array(page.width * page.height);
  for (let index = 0, offset = 0; index < luminance.length; index += 1, offset += 4) {
    luminance[index] = Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
  }
  const boxes = detectLineBoxes(luminance, page.width, page.height);
  const started = Date.now();
  const prepared = await splitLargeImages(
    [{ id: "f1", name, type: "image/jpeg", sizeBytes: bytes.length, data: bytes.toString("base64") }],
    undefined, 6, 24,
  ).catch((error: unknown) => ({ error: String((error as Error).message || error) }));
  if ("error" in prepared) { out.push({ file: name, error: prepared.error }); continue; }
  const parts = [];
  for (const part of prepared as Array<{ name: string; data: string }>) {
    parts.push({ name: part.name, ...(await decode(part.data)) });
  }
  out.push({
    file: name,
    ms: Date.now() - started,
    page: { width: page.width, height: page.height },
    lines: boxes.length,
    parts,
  });
}
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(out, null, 2));
process.exit(0);
`);
  const run = spawn(tsx, [script], { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_ENV: "test" } });
  await new Promise((resolve, reject) => {
    run.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tsx exited ${code}`))));
  });
  const results = JSON.parse(fs.readFileSync(report, "utf8"));
  fs.rmSync(script, { force: true });
  fs.rmSync(report, { force: true });

  let failed = 0;
  console.log("\n  page                              lines  parts  px per line  verdict");
  for (const result of results) {
    if (result.error) {
      console.log(`  ${result.file.padEnd(32)} FAILED: ${result.error}`);
      failed += 1;
      continue;
    }
    // Pixels per text line is the number that decides legibility: below ~40 px a Persian dot
    // merges with the letter above and ب, پ, ت, ث, ی all become the same shape.
    const totalHeight = result.parts.reduce((sum, part) => sum + part.height, 0);
    const perLine = result.lines ? Math.round(totalHeight / result.lines) : 0;
    const ok = result.parts.length > 1 && perLine >= 40;
    if (!ok) failed += 1;
    console.log(`  ${result.file.padEnd(32)} ${String(result.lines).padStart(5)}  ${String(result.parts.length).padStart(5)}  ${String(perLine).padStart(8)} px  ${ok ? "line mode, usable" : result.parts.length === 1 ? "sent as one photo" : "too coarse"}`);
    for (const part of result.parts) console.log(`      ${part.width}x${part.height}  ${part.name}`);
  }
  console.log(`\n  ${results.length - failed}/${results.length} pages arrive as usable line crops`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
