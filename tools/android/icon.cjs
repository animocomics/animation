#!/usr/bin/env node
/**
 * Generate Android launcher icons and splash screens from the product's source SVG.
 *
 * The web app, store collateral and Android UI all use `public/nomreh-mark.svg`. Launcher and splash
 * images are rasterized from that same vector at their final size; the adaptive-icon foreground uses
 * the SVG's exact three inner paths, without its background tile, so Android's system mask can apply.
 *
 *   node tools/android/icon.cjs
 *
 * Everything it writes is a file Capacitor's Android project already expects, so `gradle` needs no
 * extra plugin and the build stays reproducible from the repository alone.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, loadImage, Path2D } = require("@napi-rs/canvas");

const ROOT = path.join(__dirname, "..", "..");
const RES = path.join(ROOT, "android", "app", "src", "main", "res");
const MARK_FILE = path.join(ROOT, "public", "nomreh-mark.svg");

/** Colors sampled directly from `public/nomreh-mark.svg` and the app's dark surface. */
const BRAND = "#147D6F";
const DEEP = "#0D322D";
const PAPER = "#FFFFFF";
const MINT = "#B7F2D8";

/** The exact path geometry and stroke widths in the source SVG. */
const PAPER_PATH = new Path2D(
  "M18 20.5C18 17.462 20.462 15 23.5 15H42C45.038 15 47.5 17.462 47.5 20.5V43.5C47.5 46.538 45.038 49 42 49H23.5C20.462 49 18 46.538 18 43.5V20.5Z",
);
const RULES_PATH = new Path2D("M25 26H40M25 33H34");
const CHECK_PATH = new Path2D("M34 40L38 44L47 34");

/**
 * Density buckets Android asks for. Adaptive icons are 108 dp with a 72 dp safe zone, so the
 * foreground is drawn at 108 and kept inside the middle 66 %.
 */
const MIPMAPS = [
  { folder: "mipmap-mdpi", size: 48, foreground: 108 },
  { folder: "mipmap-hdpi", size: 72, foreground: 162 },
  { folder: "mipmap-xhdpi", size: 96, foreground: 216 },
  { folder: "mipmap-xxhdpi", size: 144, foreground: 324 },
  { folder: "mipmap-xxxhdpi", size: 192, foreground: 432 },
];

const SPLASHES = [
  { folder: "drawable-port-mdpi", width: 320, height: 470 },
  { folder: "drawable-port-hdpi", width: 480, height: 705 },
  { folder: "drawable-port-xhdpi", width: 640, height: 940 },
  { folder: "drawable-port-xxhdpi", width: 960, height: 1410 },
  { folder: "drawable-port-xxxhdpi", width: 1280, height: 1880 },
  { folder: "drawable-land-mdpi", width: 470, height: 320 },
  { folder: "drawable-land-hdpi", width: 705, height: 480 },
  { folder: "drawable-land-xhdpi", width: 940, height: 640 },
  { folder: "drawable-land-xxhdpi", width: 1410, height: 960 },
  { folder: "drawable-land-xxxhdpi", width: 1880, height: 1280 },
];

/** Render the complete source SVG. Skia keeps its edges vector-sharp at each output size. */
function drawMark(context, size, sourceMark) {
  context.drawImage(sourceMark, 0, 0, size, size);
}

/** Draw only the original paper, rules and check paths for an adaptive-icon foreground. */
function drawSymbol(context, size, { inset = 0.17, paper = PAPER, rules = PAPER, check = MINT } = {}) {
  const unit = size * (1 - inset * 2);
  const offset = size * inset;
  context.save();
  context.translate(offset, offset);
  context.scale(unit / 64, unit / 64);

  context.lineCap = "round";
  context.lineJoin = "round";
  context.lineWidth = 3;
  context.strokeStyle = paper;
  context.stroke(PAPER_PATH);
  context.strokeStyle = rules;
  context.stroke(RULES_PATH);
  context.lineWidth = 3.5;
  context.strokeStyle = check;
  context.stroke(CHECK_PATH);
  context.restore();
}

/** A square PNG, transparent outside the drawing when the callback leaves it transparent. */
function square(size, draw) {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, size, size);
  draw(context, size);
  const buffer = canvas.toBuffer("image/png");
  canvas.width = 1;
  canvas.height = 1;
  return buffer;
}

function write(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  return buffer.length;
}

async function main() {
  if (!fs.existsSync(MARK_FILE)) throw new Error(`source mark is missing: ${MARK_FILE}`);
  const sourceMark = await loadImage(MARK_FILE);
  let files = 0;

  for (const bucket of MIPMAPS) {
    const directory = path.join(RES, bucket.folder);
    // The legacy launcher icon is the same complete logo as the browser and store collateral.
    files += write(path.join(directory, "ic_launcher.png"), square(bucket.size, (context, size) => {
      drawMark(context, size, sourceMark);
    })) > 0 ? 1 : 0;

    // The round variant puts the same logo on a solid brand field before Android's circular mask.
    files += write(path.join(directory, "ic_launcher_round.png"), square(bucket.size, (context, size) => {
      context.save();
      context.beginPath();
      context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      context.clip();
      context.fillStyle = BRAND;
      context.fillRect(0, 0, size, size);
      drawMark(context, size, sourceMark);
      context.restore();
    })) > 0 ? 1 : 0;

    // Transparent source paths, inside the adaptive icon's 66% foreground safe zone.
    files += write(path.join(directory, "ic_launcher_foreground.png"), square(bucket.foreground, (context, size) => {
      drawSymbol(context, size);
    })) > 0 ? 1 : 0;
  }

  /* Dark brand surface, with the same source mark centered. */
  for (const splash of SPLASHES) {
    const canvas = createCanvas(splash.width, splash.height);
    const context = canvas.getContext("2d");
    context.fillStyle = DEEP;
    context.fillRect(0, 0, splash.width, splash.height);
    const size = Math.round(Math.min(splash.width, splash.height) * 0.32);
    context.save();
    context.translate((splash.width - size) / 2, (splash.height - size) / 2);
    drawMark(context, size, sourceMark);
    context.restore();
    const buffer = canvas.toBuffer("image/png");
    canvas.width = 1;
    canvas.height = 1;
    files += write(path.join(RES, splash.folder, "splash.png"), buffer) > 0 ? 1 : 0;
  }

  // The drawable the launch theme points at, for a device whose density bucket is missing.
  const base = createCanvas(480, 480);
  const baseContext = base.getContext("2d");
  baseContext.fillStyle = DEEP;
  baseContext.fillRect(0, 0, 480, 480);
  baseContext.save();
  baseContext.translate(144, 144);
  drawMark(baseContext, 192, sourceMark);
  baseContext.restore();
  files += write(path.join(RES, "drawable", "splash.png"), base.toBuffer("image/png")) > 0 ? 1 : 0;

  console.log(`launcher icons and splash screens: ${files} files in android/app/src/main/res`);
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
