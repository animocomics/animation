/**
 * Turns a folder of real screenshots into store-listing images.
 *
 * Input is whatever a person can actually produce: PNG files plus a little JSON that says which page
 * each one shows. Output is the exact sizes the three Iranian stores ask for — 1080×1920, nothing
 * scaled by hand — with a Persian title and description baked into each frame.
 *
 *   node tools/store-kit/build.cjs --run ./store-run
 *   node tools/store-kit/build.cjs --in ./my-shots --preset google
 *
 * Each output is one screen per image: the capture, full width, with a headline over the top of the
 * page and a quiet brand strip at the bottom. Three presets differ in type size and how much of the
 * capture stays visible, because each store crops its listing differently.
 *
 * Requirements: a Chromium that Playwright can drive. If `playwright` is not installed the script
 * falls back to `playwright-core`, then to `@sparticuz/chromium`, and finally tells you the one
 * command that fixes it.
 */
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./chromium.cjs");

/* ---------- arguments ---------- */

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const RUN_DIR = flag("run", "");
const IN_DIR = flag("in", "");
const PROFILE_PATH = path.resolve(flag("profile", path.join(__dirname, "profiles", "nomreh.json")));
const OUT_DIR = path.resolve(flag("out", path.join(RUN_DIR || IN_DIR || ".", "store-out")));
const PRESET = flag("preset", "all");
const FONT_DIR = flag("font", path.join(__dirname, "..", "..", "presentation", "fonts"));
const LIB_PATH = process.env.CHROME_LIB_PATH || "";

/*
 * Everything that belongs to one product rather than to the framing: its name, its colours, its
 * marks, and the store slot it targets. A profile is a small JSON file (see `profiles/`), so the
 * same captures can be framed for another product by pointing --profile at another file.
 */
const DEFAULT_BRAND = {
  name: "نمره",
  tagline: "دستیار تصحیح آزمون",
  mark: "ن",
  dark: "#0d322d",
  lime: "#c7ed9c",
  ink: "#f3f8f6",
  sub: "#cfe3da",
};

const DEFAULT_SLOT = { width: 1080, height: 1920 };

/* Three ready-made framings. They differ only in type size, safe margins and how much of the top of
 * the frame the headline may cover, so the same run can be rebuilt for each listing without
 * touching the captures. `head` is where the text block ends, `solid` how far down the dark panel
 * stays opaque before it fades into the picture. */
const DEFAULT_PRESETS = {
  google: {
    label: "Google Play",
    head: 520, solid: 470, fadeEnd: 900, footer: 104, title: 66, body: 33, pad: 68,
    note: "Balanced: headline over the top of the screen, picture visible from the middle down.",
  },
  bazaar: {
    label: "کافه‌بازار",
    head: 580, solid: 530, fadeEnd: 980, footer: 112, title: 74, body: 36, pad: 72,
    note: "Larger type: Bazaar listings are often browsed on a small thumbnail.",
  },
  myket: {
    label: "مایکت",
    head: 470, solid: 420, fadeEnd: 830, footer: 96, title: 62, body: 32, pad: 64,
    note: "Tighter type and wider picture: a shorter headline, more of the screen.",
  },
};

const PROFILE = fs.existsSync(PROFILE_PATH) ? JSON.parse(fs.readFileSync(PROFILE_PATH, "utf8")) : {};
const BRAND = { ...DEFAULT_BRAND, ...(PROFILE.brand || {}) };
const BRAND_MARK_FILE = BRAND.markImage ? path.resolve(path.dirname(PROFILE_PATH), BRAND.markImage) : "";
if (BRAND_MARK_FILE && !fs.existsSync(BRAND_MARK_FILE)) {
  throw new Error(`brand mark image not found: ${BRAND_MARK_FILE}`);
}
const BRAND_MARK_DATA = BRAND_MARK_FILE
  ? `data:image/svg+xml;base64,${fs.readFileSync(BRAND_MARK_FILE).toString("base64")}`
  : "";
const SLOT = { ...DEFAULT_SLOT, ...(PROFILE.slot || {}) };
/* Per-profile presets are merged key by key: a profile that only wants a taller headline panel
 * should not have to repeat the type sizes. Anything it leaves out comes from the defaults. */
const PRESETS = Object.fromEntries(
  Object.entries(DEFAULT_PRESETS).map(([key, base]) => [key, { ...base, ...((PROFILE.presets || {})[key] || {}) }]),
);
for (const [key, preset] of Object.entries(PRESETS)) {
  for (const field of ["head", "solid", "fadeEnd", "footer", "title", "body", "pad"]) {
    if (typeof preset[field] !== "number" || !Number.isFinite(preset[field])) {
      throw new Error(`preset “${key}”: ${field} must be a number (got ${JSON.stringify(preset[field])})`);
    }
  }
}

/* Words a review team can reject a listing for: unverifiable superlatives, prices, guarantees. The
 * builder only warns — the decision stays with the person submitting. */
const FLAGS = ["بهترین", "اولین", "انقلابی", "رایگان", "تضمینی", "شمارهٔ ۱", "شماره ۱", "۱۰۰٪", "۱۰۰%", "بی‌نظیر", "معجزه"];

/* ---------- input ---------- */

function manifestPath() {
  if (RUN_DIR) return path.join(RUN_DIR, "run.json");
  if (IN_DIR) return path.join(OUT_DIR, "run.json");
  return "";
}

function readManifest() {
  const file = manifestPath();
  if (!file) return null;
  if (!fs.existsSync(file)) {
    if (RUN_DIR) throw new Error(`no run.json in ${RUN_DIR} — is --run pointing at a capture run?`);
    return null;
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function collectLooseShots() {
  const files = fs
    .readdirSync(IN_DIR)
    .filter((name) => /\.(png|jpe?g)$/i.test(name))
    .sort();
  if (!files.length) throw new Error(`no .png or .jpg files in ${IN_DIR}`);
  return {
    shots: files.map((name, index) => ({
      file: name,
      title: `صفحهٔ ${index + 1}`,
      body: "",
      route: name,
    })),
    root: IN_DIR,
  };
}

function loadShots() {
  const manifest = readManifest();
  const loose = !manifest ? collectLooseShots() : null;
  const root = manifest ? path.dirname(manifestPath()) : IN_DIR;
  const shots = (manifest ? manifest.shots : loose.shots).map((shot, index) => ({
    index,
    file: path.resolve(root, shot.file),
    url: shot.url || "",
    route: shot.route || "",
    title: shot.title || `صفحهٔ ${index + 1}`,
    body: shot.body || "",
  }));
  for (const shot of shots) {
    if (!fs.existsSync(shot.file)) throw new Error(`missing capture: ${shot.file}`);
  }
  return { shots, manifest };
}

/* Turns a profile's hex colour into an rgba() so the fades always match it. */
function tint(hex, alpha) {
  const clean = String(hex).replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const n = Number.parseInt(full, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/* ---------- assets ---------- */

function fontFaces() {
  const wanted = [
    ["Vazirmatn-Regular.ttf", 400],
    ["Vazirmatn-Bold.ttf", 700],
    ["Vazirmatn-Black.ttf", 900],
  ];
  const faces = [];
  for (const [file, weight] of wanted) {
    const full = path.join(FONT_DIR, file);
    if (!fs.existsSync(full)) continue;
    faces.push(
      `@font-face{font-family:"Vazirmatn";src:url("data:font/ttf;base64,${fs.readFileSync(full).toString("base64")}") format("truetype");font-weight:${weight};font-display:block}`,
    );
  }
  if (!faces.length) {
    console.warn(`! no Vazirmatn in ${FONT_DIR} — falling back to the browser's Persian font (pass --font <dir>)`);
  }
  return faces.join("\n");
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/* Splits a long Persian line into at most two balanced lines, so the headline never runs to a
 * third row and never strands a single word. */
function headline(text, maxChars = 26) {
  const words = String(text).trim().split(/\s+/);
  if (words.length === 1 || text.length <= maxChars) return escapeHtml(text);
  let best = { at: 1, gap: Infinity };
  for (let at = 1; at < words.length; at += 1) {
    const first = words.slice(0, at).join(" ");
    const second = words.slice(at).join(" ");
    const gap = Math.abs(first.length - second.length);
    if (second.length <= maxChars && gap < best.gap) best = { at, gap };
  }
  return `${escapeHtml(words.slice(0, best.at).join(" "))}<br>${escapeHtml(words.slice(best.at).join(" "))}`;
}

/* ---------- the frame ---------- */

function shotHtml(shot, preset, source) {
  return `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>
${fontFaces()}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${SLOT.width}px;height:${SLOT.height}px;overflow:hidden}
body{font-family:"Vazirmatn",Tahoma,sans-serif;background:#fff;color:${BRAND.ink};-webkit-font-smoothing:antialiased}

.frame{position:relative;width:${SLOT.width}px;height:${SLOT.height}px;overflow:hidden;background:${BRAND.dark}}

/* The capture: full width from the top, cropped at the bottom only. A tap target that is 412 css
 * wide lands at 1080 here, so nothing inside the picture is resampled more than once. */
.shot{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:top center;display:block}

/* The panel: opaque under the headline — the app has its own title bar up there, and two titles
 * fighting for the same line reads as a collage. It fades out over the next few hundred pixels, so
 * the picture arrives without a hard edge. */
.scrim{position:absolute;left:0;right:0;top:0;height:${preset.fadeEnd}px;
  background:linear-gradient(180deg,${BRAND.dark} 0%,${BRAND.dark} ${preset.solid}px,${tint(BRAND.dark, 0.97)} ${preset.solid + (preset.fadeEnd - preset.solid) * 0.46}px,${tint(BRAND.dark, 0.72)} ${preset.solid + (preset.fadeEnd - preset.solid) * 0.76}px,${tint(BRAND.dark, 0)} 100%)}

.head{position:absolute;left:0;right:0;top:0;padding:${Math.round(preset.pad * 0.62)}px ${preset.pad}px 0;height:${preset.head}px;display:flex;flex-direction:column;justify-content:flex-start}

.eyebrow{align-self:flex-start;display:inline-flex;align-items:center;gap:10px;font-size:26px;font-weight:700;color:${BRAND.lime};
  background:${tint(BRAND.lime, 0.14)};border:1.5px solid ${tint(BRAND.lime, 0.34)};border-radius:999px;padding:9px 22px}
.eyebrow i{width:9px;height:9px;border-radius:50%;background:${BRAND.lime};display:block}
h1{font-size:${preset.title}px;font-weight:900;line-height:1.38;margin-top:26px;letter-spacing:-.4px;color:${BRAND.ink}}
p{font-size:${preset.body}px;font-weight:400;line-height:1.72;color:${BRAND.sub};margin-top:20px;max-width:${SLOT.width - preset.pad * 2}px}

/* A soft landing where the picture meets the bottom strip, so the two read as one frame. */
.land{position:absolute;left:0;right:0;bottom:${preset.footer}px;height:150px;
  background:linear-gradient(180deg,${tint(BRAND.dark, 0)},${tint(BRAND.dark, 0.55)})}

.foot{position:absolute;left:0;right:0;bottom:0;height:${preset.footer}px;display:flex;align-items:center;justify-content:space-between;
  gap:24px;padding:0 ${preset.pad}px;background:${BRAND.dark};border-top:2px solid ${tint(BRAND.lime, 0.28)}}
.brand{display:flex;align-items:center;gap:16px}
.brand span{width:52px;height:52px;border-radius:17px;background:${BRAND.lime};color:${BRAND.dark};font-size:30px;font-weight:900;
  display:inline-flex;align-items:center;justify-content:center}
.brand span.is-image{background:transparent}
.brand span img{display:block;width:100%;height:100%;object-fit:contain}
.brand strong{font-size:30px;font-weight:900;display:block;line-height:1.2}
.brand small{font-size:20px;font-weight:400;color:${BRAND.lime};display:block}
.brand .sample-label{font-size:15px;font-weight:600;color:${BRAND.sub};display:block}
.step{font-size:22px;font-weight:700;color:${tint(BRAND.lime, 0.8)};letter-spacing:.5px}
</style></head><body>
<div class="frame">
  <img class="shot" src="${source}" alt="">
  <div class="scrim"></div>
  <div class="head">
    <div class="eyebrow"><i></i>${escapeHtml(BRAND.tagline)}</div>
    <h1>${headline(shot.title)}</h1>
    <p>${escapeHtml(shot.body)}</p>
  </div>
  <div class="land"></div>
  <div class="foot">
    <div class="brand"><span class="${BRAND_MARK_DATA ? "is-image" : ""}">${BRAND_MARK_DATA ? `<img src="${BRAND_MARK_DATA}" alt="">` : escapeHtml(BRAND.mark)}</span><div><strong>${escapeHtml(BRAND.name)}</strong><small>${escapeHtml(BRAND.tagline)}</small>${BRAND.sampleLabel ? `<small class="sample-label">${escapeHtml(BRAND.sampleLabel)}</small>` : ""}</div></div>
    <div class="step">${shot.index + 1} از ${shot.total}</div>
  </div>
</div>
</body></html>`;
}

/* ---------- a run manifest from loose images ---------- */

/* `--in` is for the ordinary case: a handful of PNGs, no run folder. Writing the manifest next to
 * them means the titles become editable — the build never guesses twice. */
function writeManifest(inDir, outDir) {
  const files = fs.readdirSync(inDir).filter((name) => /\.(png|jpe?g)$/i.test(name)).sort();
  const manifest = path.join(outDir, "run.json");
  if (fs.existsSync(manifest)) {
    console.log(`using the titles already in ${path.relative(process.cwd(), manifest)}`);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const shots = files.map((name, index) => ({
    file: path.relative(outDir, path.join(inDir, name)),
    title: `صفحهٔ ${index + 1}`,
    body: "",
  }));
  shots.forEach((shot, index) => (shot.title = `صفحهٔ ${index + 1}`));
  fs.writeFileSync(manifest, JSON.stringify({ app: "", viewport: null, scale: null, shots }, null, 2));
  console.log(`wrote ${path.relative(process.cwd(), manifest)} — put a Persian title on each shot and run again`);
}

/* ---------- output checks ---------- */

function pngSize(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.readUInt32BE(12) !== 0x49484452) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function lint(text, where) {
  for (const word of FLAGS) {
    if (text.includes(word)) console.warn(`! ${where} contains “${word}” — stores can reject unverifiable claims`);
  }
}

/* ---------- build ---------- */

(async () => {
  if (!RUN_DIR && !IN_DIR) {
    console.error("Pass --run <capture folder> or --in <folder of images>.");
    process.exit(1);
  }

  if (IN_DIR && !RUN_DIR) writeManifest(IN_DIR, OUT_DIR);
  const { shots } = loadShots();
  shots.forEach((shot) => (shot.total = shots.length));
  shots.forEach((shot) => lint(`${shot.title} ${shot.body}`, `shot ${shot.index + 1}`));

  const stores = PRESET === "all" ? Object.keys(PRESETS) : PRESET.split(",").map((s) => s.trim());
  for (const store of stores) {
    if (!PRESETS[store]) {
      console.error(`unknown preset “${store}” — use ${Object.keys(PRESETS).join(", ")} or all`);
      process.exit(1);
    }
  }

  const { instance, label } = await launch();
  console.log(`browser: ${label}`);

  const page = await instance.newPage({ viewport: SLOT, deviceScaleFactor: 1 });
  const report = [];

  for (const store of stores) {
    const preset = PRESETS[store];
    const dir = path.join(OUT_DIR, store);
    fs.mkdirSync(dir, { recursive: true });

    for (const shot of shots) {
      const source = `data:image/png;base64,${fs.readFileSync(shot.file).toString("base64")}`;
      await page.setContent(shotHtml(shot, preset, source), { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(120);

      const name = `${String(shot.index + 1).padStart(2, "0")}-${store}-${SLOT.width}x${SLOT.height}.png`;
      const file = path.join(dir, name);
      await page.screenshot({ path: file, clip: { x: 0, y: 0, ...SLOT } });

      const size = pngSize(file);
      if (!size || size.width !== SLOT.width || size.height !== SLOT.height) {
        throw new Error(`${file} came out ${size ? `${size.width}×${size.height}` : "unreadable"}, expected ${SLOT.width}×${SLOT.height}`);
      }
      report.push({ store, file: path.relative(OUT_DIR, file), title: shot.title, source: path.relative(process.cwd(), shot.file), url: shot.url, size });
    }

    /* One sheet per store: every slide side by side, at a quarter size, so the set can be judged as
     * a set before it is uploaded. */
    const sheet = await instance.newPage({ viewport: { width: 2160, height: 480 }, deviceScaleFactor: 1 });
    const cells = shots
      .map((shot, index) => {
        const name = `${String(index + 1).padStart(2, "0")}-${store}-${SLOT.width}x${SLOT.height}.png`;
        return `<img src="data:image/png;base64,${fs.readFileSync(path.join(dir, name)).toString("base64")}">`;
      })
      .join("");
    await sheet.setContent(
      `<!doctype html><html><head><style>*{margin:0;padding:0}body{background:#0b2622;display:flex;gap:10px;padding:10px}img{width:310px;height:auto;display:block;border-radius:8px}</style></head><body>${cells}</body></html>`,
      { waitUntil: "load" },
    );
    const sheetFile = path.join(OUT_DIR, `preview-${store}.png`);
    await sheet.setViewportSize({ width: shots.length * 320 + 20, height: 580 });
    await sheet.screenshot({ path: sheetFile, fullPage: true });
    await sheet.close();
    console.log(`${store}: ${shots.length} image(s) in ${path.relative(process.cwd(), dir)}  ·  preview-${store}.png`);
  }

  fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify({ slot: SLOT, generatedAt: new Date().toISOString(), images: report }, null, 2));
  console.log(`manifest.json  ·  ${report.length} image(s)  ·  every one ${SLOT.width}×${SLOT.height}`);

  await instance.close();
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
