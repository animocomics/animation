import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { enhancePhoto, looksLikeInkOnPaper, looksLikeLowLightPaper, preparePageImages, splitLargeImages } from "../lib/server/pdf-vision";
import { measurePageQuality } from "../lib/server/page-quality";

/**
 * The operator's notebook photo: blue-black pen on blue-tinted paper, lit from one
 * side. Ink is distinguished by being *less red* than its paper — which is also
 * exactly how a printed scan does not look. Getting this wrong in either direction
 * costs accuracy: enhancing a clean scan adds artefacts, and skipping a photo leaves
 * the model squinting at a grey page.
 */
function sample(red: number, green: number, blue: number) {
  return { red, green, blue };
}

test("a photographed handwritten page is recognised as ink on paper", () => {
  const page = [
    ...Array.from({ length: 700 }, () => sample(238, 244, 250)), // paper
    ...Array.from({ length: 300 }, () => sample(120, 140, 190)), // blue ink
  ];
  assert.equal(looksLikeInkOnPaper(page), true);
});

test("a printed black-on-white scan is not touched", () => {
  // Black text has all three channels equally low: no blue excess, so no enhancement.
  const scan = [
    ...Array.from({ length: 800 }, () => sample(252, 252, 252)),
    ...Array.from({ length: 200 }, () => sample(20, 20, 20)),
  ];
  assert.equal(looksLikeInkOnPaper(scan), false);
});

test("a dark photo of a dark surface is not mistaken for a page", () => {
  const dark = Array.from({ length: 1000 }, () => sample(30, 34, 90));
  assert.equal(looksLikeInkOnPaper(dark), false);
});

test("too little data means no decision, and no change to the file", () => {
  assert.equal(looksLikeInkOnPaper([sample(240, 245, 250)]), false);
});

test("recognises a dim neutral page but leaves a bright scan and a dark scene alone", () => {
  const dimPage = [
    ...Array.from({ length: 800 }, () => sample(180, 176, 168)),
    ...Array.from({ length: 100 }, () => sample(58, 56, 52)),
  ];
  const brightScan = [
    ...Array.from({ length: 800 }, () => sample(250, 250, 250)),
    ...Array.from({ length: 100 }, () => sample(20, 20, 20)),
  ];
  const adequatelyLitGreyPaper = [
    ...Array.from({ length: 800 }, () => sample(232, 232, 232)),
    ...Array.from({ length: 100 }, () => sample(60, 60, 60)),
  ];
  const darkScene = [
    ...Array.from({ length: 800 }, () => sample(45, 45, 45)),
    ...Array.from({ length: 200 }, () => sample(205, 205, 205)),
  ];
  assert.equal(looksLikeLowLightPaper(dimPage), true);
  assert.equal(looksLikeLowLightPaper(brightScan), false);
  assert.equal(looksLikeLowLightPaper(adequatelyLitGreyPaper), false);
  assert.equal(looksLikeLowLightPaper(darkScene), false);
});

function dimHandwrittenPage() {
  const width = 320;
  const height = 420;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "rgb(180,176,168)";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "rgb(58,56,52)";
  for (let line = 0; line < 9; line += 1) {
    const y = 24 + line * 40;
    for (let stroke = 0; stroke < 10; stroke += 1) {
      const x = 20 + stroke * 28 + (line % 2) * 2;
      context.fillRect(x, y + (stroke % 2), 4, 18);
      if (stroke % 2 === 0) context.fillRect(x + 1, y - 4, 3, 3);
    }
  }
  // A small red teacher mark stays distinguishable; the dim-page path preserves hue.
  context.fillStyle = "rgb(170,32,32)";
  context.fillRect(278, 380, 20, 16);
  return { name: "dim-page.png", type: "image/png", data: canvas.toBuffer("image/png").toString("base64") };
}

async function readPixel(file: ReturnType<typeof dimHandwrittenPage>, x: number, y: number) {
  const image = await loadImage(Buffer.from(file.data, "base64"));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const data = context.getImageData(x, y, 1, 1).data;
  return { width: image.width, height: image.height, red: data[0], green: data[1], blue: data[2], luminance: Math.round(0.299 * data[0] + 0.587 * data[1] + 0.114 * data[2]) };
}

test("local contrast lift improves dim handwriting without resizing or crushing a stroke", async () => {
  const source = dimHandwrittenPage();
  const before = await measurePageQuality([source]);
  const enhanced = await enhancePhoto(source);
  const after = await measurePageQuality([enhanced]);
  assert.notEqual(enhanced, source, "a dim neutral page should use the local enhancement path");
  assert.equal(enhanced.type, "image/jpeg");
  assert.ok(before && after);
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);
  assert.ok(after.contrast > before.contrast + 10, `expected a measurable contrast gain (${before.contrast} → ${after.contrast})`);

  const originalPaper = await readPixel(source, 0, 0);
  const originalInk = await readPixel(source, 21, 24);
  const processedPaper = await readPixel(enhanced, 0, 0);
  const processedInk = await readPixel(enhanced, 21, 24);
  assert.ok(processedPaper.luminance - processedInk.luminance > originalPaper.luminance - originalInk.luminance);
  assert.ok(processedInk.luminance > 0 && processedInk.luminance < 70, "the stroke remains visible, not clipped to black");
  const coloredMark = await readPixel(enhanced, 288, 385);
  assert.ok(coloredMark.red > coloredMark.green + 60, "colored teacher marks retain their hue");
});

test("dim real page samples gain measurable contrast at the same dimensions", async () => {
  for (const name of ["233405_300.jpg", "0fbceb1c5fee45358cf3f8228ab54129.jpg"]) {
    const source = {
      name,
      type: "image/jpeg",
      data: readFileSync(new URL(`../.reads/${name}`, import.meta.url)).toString("base64"),
    };
    const before = await measurePageQuality([source]);
    const enhanced = await enhancePhoto(source);
    const after = await measurePageQuality([enhanced]);
    assert.notEqual(enhanced, source, `${name} should use the low-light path`);
    assert.ok(before && after);
    assert.ok(after.contrast >= before.contrast + 15, `${name}: expected measured contrast to improve (${before.contrast} → ${after.contrast})`);
    assert.deepEqual([after.width, after.height], [before.width, before.height]);
  }
});

test("low-light lifting does not alter the crop count on the precise second-pass path", async () => {
  const source = {
    name: "0fbceb1c5fee45358cf3f8228ab54129.jpg",
    type: "image/jpeg",
    data: readFileSync(new URL("../.reads/0fbceb1c5fee45358cf3f8228ab54129.jpg", import.meta.url)).toString("base64"),
  };
  const rawParts = await splitLargeImages([source], undefined, 6, 12);
  const preciseParts = await preparePageImages(source, { provider: "gemini", maxParts: 6, lineParts: 12 });
  assert.equal(preciseParts.length, rawParts.length, "the new tone lift must not increase the image-token load");
});
