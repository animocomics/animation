#!/usr/bin/env node
/**
 * The launcher icon and the splash screen, generated from the product's own mark.
 *
 * Capacitor's template ships a blue "C" and a blank white splash. Shipping that would mean the app on
 * a teacher's phone is recognisably a template, and the first thing they see after tapping it is a
 * white flash. Both are generated here from the same SVG that the web app uses, so the icon in the
 * store, the icon in the launcher and the icon in the browser are one drawing.
 *
 * The mark is drawn from geometry rather than rasterised from the SVG file on purpose: the repo's
 * `public/nomreh-mark.svg` has a 64 px viewBox, and scaling that to 432 px with a string-replace is
 * how an icon ends up with a soft edge. The shapes are the same four paths, at any size.
 *
 *   node tools/android/icon.cjs
 *
 * Everything it writes is a file Capacitor's Android project already expects, so `gradle` needs no
 * extra plugin and the build stays reproducible from the repository alone.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas } = require("@napi-rs/canvas");

const ROOT = path.join(__dirname, "..", "..");
const RES = path.join(ROOT, "android", "app", "src", "main", "res");

/** The brand, measured from the app's own stylesheet rather than invented here. */
const BRAND = "#14b8a6";
const DEEP = "#0f172a";
const INK = "#04231f";
const LIGHT = "#b7f2d8";

/**
 * Density buckets Android asks for. `adaptive` icons are 108 dp with a 72 dp safe zone, so the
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

/**
 * The mark, in a 0..1 unit box.
 *
 * Drawn rather than traced: a rounded square, two text lines and a check — the same construction as
 * `public/nomreh-mark.svg`, expressed so that any pixel size is exact.
 */
function drawMark(context, size, options = {}) {
  const { background = BRAND, ink = INK, accent = LIGHT, inset = 0 } = options;
  const unit = size * (1 - inset * 2);
  const x = size * inset;
  const y = size * inset;
  const radius = unit * 0.3;
  roundedRect(context, x, y, unit, unit, radius);
  context.fillStyle = background;
  context.fill();

  // Two ruled lines, as on the sheet the product grades.
  context.strokeStyle = ink;
  context.lineWidth = unit * 0.062;
  context.lineCap = "round";
  line(context, x + unit * 0.24, y + unit * 0.3, x + unit * 0.66, y + unit * 0.3);
  line(context, x + unit * 0.24, y + unit * 0.44, x + unit * 0.5, y + unit * 0.44);

  // The tick: a mark given, not a page read.
  context.strokeStyle = accent;
  context.lineWidth = unit * 0.07;
  context.beginPath();
  context.moveTo(x + unit * 0.36, y + unit * 0.64);
  context.lineTo(x + unit * 0.47, y + unit * 0.75);
  context.lineTo(x + unit * 0.7, y + unit * 0.5);
  context.stroke();
}

function roundedRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + width, y, x + width, y + height, radius);
  context.arcTo(x + width, y + height, x, y + height, radius);
  context.arcTo(x, y + height, x, y, radius);
  context.arcTo(x, y, x + width, y, radius);
  context.closePath();
}

function line(context, x1, y1, x2, y2) {
  context.beginPath();
  context.moveTo(x1, y1);
  context.lineTo(x2, y2);
  context.stroke();
}

/** A square PNG of `size`, transparent outside the mark when `inset` is used. */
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

function main() {
  let files = 0;
  for (const bucket of MIPMAPS) {
    const directory = path.join(RES, bucket.folder);
    // The launcher icon: the mark filling the tile, as a legacy (pre-Android-8) launcher draws it.
    files += write(path.join(directory, "ic_launcher.png"), square(bucket.size, (context, size) => drawMark(context, size))) > 0 ? 1 : 0;
    // The round variant: a circle, so a launcher with round icons does not show a square in a mask.
    files += write(path.join(directory, "ic_launcher_round.png"), square(bucket.size, (context, size) => {
      context.save();
      context.beginPath();
      context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      context.clip();
      context.fillStyle = BRAND;
      context.fillRect(0, 0, size, size);
      drawMark(context, size, { background: "transparent", ink: INK, accent: LIGHT });
      context.restore();
    })) > 0 ? 1 : 0;
    // The adaptive foreground: transparent, and the mark kept inside the 66 % safe zone.
    files += write(path.join(directory, "ic_launcher_foreground.png"), square(bucket.foreground, (context, size) => {
      drawMark(context, size, { background: "transparent", ink: INK, accent: LIGHT, inset: 0.17 });
    })) > 0 ? 1 : 0;
  }

  /* The splash: the product's dark background with the mark centred, no logo soup and no slogan. */
  for (const splash of SPLASHES) {
    const canvas = createCanvas(splash.width, splash.height);
    const context = canvas.getContext("2d");
    context.fillStyle = DEEP;
    context.fillRect(0, 0, splash.width, splash.height);
    const size = Math.round(Math.min(splash.width, splash.height) * 0.32);
    context.save();
    context.translate((splash.width - size) / 2, (splash.height - size) / 2);
    drawMark(context, size);
    context.restore();
    const buffer = canvas.toBuffer("image/png");
    canvas.width = 1;
    canvas.height = 1;
    files += write(path.join(RES, splash.folder, "splash.png"), buffer) > 0 ? 1 : 0;
  }
  // The drawable the launch theme points at, for a device whose bucket is missing.
  const base = createCanvas(480, 480);
  const baseContext = base.getContext("2d");
  baseContext.fillStyle = DEEP;
  baseContext.fillRect(0, 0, 480, 480);
  baseContext.save();
  baseContext.translate(144, 144);
  drawMark(baseContext, 192);
  baseContext.restore();
  files += write(path.join(RES, "drawable", "splash.png"), base.toBuffer("image/png")) > 0 ? 1 : 0;

  console.log(`launcher icons and splash screens: ${files} files in android/app/src/main/res`);
}

main();
