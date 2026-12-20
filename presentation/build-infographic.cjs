/**
 * Builds the two-page «نمره» infographic as PNG (and a small PDF that embeds both).
 *
 * Canvas is used rather than HTML because the sandbox has no browser: this is the one path that
 * rasterises real Persian shaping (joining, نیم‌فاصله, bidi) with the product's own font. Every text
 * block is measured and wrapped before it is drawn, so nothing overflows a card.
 *
 * Run: node presentation/build-infographic.cjs
 */
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const fs = require("node:fs");
const path = require("node:path");

const HERE = __dirname;
const FONT_DIR = path.join(HERE, "fonts");
const BRAND_MARK = path.join(HERE, "..", "public", "nomreh-mark.svg");
for (const weight of ["Regular", "Medium", "SemiBold", "Bold", "ExtraBold", "Black"]) {
  GlobalFonts.registerFromPath(path.join(FONT_DIR, `Vazirmatn-${weight}.ttf`), `Vazir${weight}`);
}

const W = 1700;
const H = 2400;

const C = {
  paper: "#f7f8f4",
  surface: "#ffffff",
  ink: "#0e2b26",
  inkSoft: "#365049",
  muted: "#6d7f79",
  line: "#e2e8e3",
  lineStrong: "#cfd8d2",
  brand: "#147d6f",
  brandDeep: "#0d322d",
  mint: "#e6f4ee",
  mintStrong: "#c3e6d7",
  lime: "#c9ed9b",
  amber: "#a85f14",
  amberBg: "#fdf2e0",
  blue: "#3d6f9a",
  blueBg: "#ecf4fb",
  violet: "#6c5c9c",
  violetBg: "#f1eef9",
};

/* ---------------------------------------------------------------- primitives */

function roundRect(g, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + radius, y);
  g.arcTo(x + w, y, x + w, y + h, radius);
  g.arcTo(x + w, y + h, x, y + h, radius);
  g.arcTo(x, y + h, x, y, radius);
  g.arcTo(x, y, x + w, y, radius);
  g.closePath();
}

function card(g, x, y, w, h, options = {}) {
  const { fill = C.surface, stroke = C.line, radius = 26, shadow = true } = options;
  g.save();
  if (shadow) {
    g.shadowColor = "rgba(13,50,45,0.07)";
    g.shadowBlur = 26;
    g.shadowOffsetY = 10;
  }
  roundRect(g, x, y, w, h, radius);
  g.fillStyle = fill;
  g.fill();
  g.restore();
  if (stroke) {
    roundRect(g, x + 0.5, y + 0.5, w - 1, h - 1, radius);
    g.strokeStyle = stroke;
    g.lineWidth = 1.4;
    g.stroke();
  }
}

function label(g, text, x, y, { color = C.muted, size = 22, weight = "Medium", align = "right" } = {}) {
  g.save();
  g.direction = "rtl";
  g.textAlign = align;
  g.textBaseline = "alphabetic";
  g.fillStyle = color;
  g.font = `${size}px Vazir${weight}`;
  g.fillText(text, x, y);
  g.restore();
}

/**
 * Wraps Persian text to a pixel width. Measurement needs the same font as the draw call.
 *
 * A greedy wrap left one-word lines ("می‌کند." alone on the last line of a card), which reads as a
 * mistake. When the last line is a single word, a word is moved down from the line above if that
 * produces two balanced lines — the standard fix, applied only when it actually helps.
 */
function wrap(g, text, maxWidth, font) {
  g.save();
  g.font = font;
  const words = text.split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (g.measureText(candidate).width <= maxWidth || !current) current = candidate;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  g.restore();

  if (lines.length > 1 && !lines[lines.length - 1].includes(" ")) {
    const previous = lines[lines.length - 2].split(" ");
    if (previous.length > 2) {
      const moved = previous.pop();
      const rebuilt = `${moved} ${lines[lines.length - 1]}`;
      g.save();
      g.font = font;
      const fits = g.measureText(rebuilt).width <= maxWidth;
      g.restore();
      if (fits) {
        lines[lines.length - 2] = previous.join(" ");
        lines[lines.length - 1] = rebuilt;
      }
    }
  }
  return lines;
}

/** Width of a single line, in the font it will be drawn with. */
function measure(g, text, size, weight = "Regular") {
  g.save();
  g.font = `${size}px Vazir${weight}`;
  const width = g.measureText(text).width;
  g.restore();
  return width;
}

/** Draws wrapped Persian text; returns the height used. */
function paragraph(g, text, x, y, maxWidth, options = {}) {
  const { size = 26, weight = "Regular", color = C.inkSoft, lineHeight = 1.72, align = "right" } = options;
  const font = `${size}px Vazir${weight}`;
  const lines = wrap(g, text, maxWidth, font);
  g.save();
  g.direction = "rtl";
  g.textAlign = align;
  g.textBaseline = "alphabetic";
  g.fillStyle = color;
  g.font = font;
  let cursor = y;
  for (const line of lines) {
    g.fillText(line, x, cursor);
    cursor += size * lineHeight;
  }
  g.restore();
  return { height: lines.length * size * lineHeight, lines: lines.length };
}

const faDigits = (value) => String(value).replace(/[0-9]/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);

function pill(g, text, x, y, options = {}) {
  const { size = 21, weight = "SemiBold", bg = C.mint, fg = C.brand, padX = 20, padY = 13, align = "right" } = options;
  g.save();
  g.font = `${size}px Vazir${weight}`;
  const width = g.measureText(text).width + padX * 2;
  const height = size + padY * 2;
  const left = align === "right" ? x - width : x;
  roundRect(g, left, y, width, height, height / 2);
  g.fillStyle = bg;
  g.fill();
  g.direction = "rtl";
  g.textAlign = "right";
  g.textBaseline = "middle";
  g.fillStyle = fg;
  g.fillText(text, left + width - padX, y + height / 2 + 1);
  g.restore();
  return { width, height };
}

/* ---------------------------------------------------------------- icons */

const ICONS = {
  clock(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.arc(cx, cy, s, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(cx, cy - s * 0.52); g.lineTo(cx, cy); g.lineTo(cx + s * 0.42, cy + s * 0.28); g.stroke();
  },
  scale(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.moveTo(cx, cy - s); g.lineTo(cx, cy + s * 0.9); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.95, cy - s * 0.45); g.lineTo(cx + s * 0.95, cy - s * 0.45); g.stroke();
    g.beginPath(); g.arc(cx - s * 0.95, cy - s * 0.1, s * 0.42, Math.PI, 0); g.stroke();
    g.beginPath(); g.arc(cx + s * 0.95, cy - s * 0.1, s * 0.42, Math.PI, 0); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.45, cy + s * 0.9); g.lineTo(cx + s * 0.45, cy + s * 0.9); g.stroke();
  },
  chat(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    roundRect(g, cx - s, cy - s * 0.8, s * 2, s * 1.4, s * 0.38); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.35, cy + s * 0.6); g.lineTo(cx - s * 0.1, cy + s * 1.05); g.lineTo(cx + s * 0.15, cy + s * 0.6); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.45, cy - s * 0.2); g.lineTo(cx + s * 0.5, cy - s * 0.2); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.1, cy + s * 0.2); g.lineTo(cx + s * 0.5, cy + s * 0.2); g.stroke();
  },
  scan(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    const arm = s * 0.45;
    for (const [sx, sy, dx, dy] of [[-1, -1, 1, 1], [1, -1, -1, 1], [-1, 1, 1, -1], [1, 1, -1, -1]]) {
      g.beginPath();
      g.moveTo(cx + sx * s, cy + sy * s + dy * arm);
      g.lineTo(cx + sx * s, cy + sy * s);
      g.lineTo(cx + sx * s + dx * arm, cy + sy * s);
      g.stroke();
    }
    g.beginPath(); g.moveTo(cx - s * 0.5, cy + s * 0.1); g.lineTo(cx + s * 0.5, cy + s * 0.1); g.stroke();
  },
  userCheck(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.arc(cx - s * 0.25, cy - s * 0.45, s * 0.42, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx - s * 0.25, cy + s * 0.95, s * 0.82, Math.PI * 1.15, Math.PI * 1.85); g.stroke();
    g.beginPath(); g.moveTo(cx + s * 0.25, cy + s * 0.35); g.lineTo(cx + s * 0.55, cy + s * 0.65); g.lineTo(cx + s * 1.0, cy + s * 0.05); g.stroke();
  },
  ruler(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.save();
    g.translate(cx, cy);
    g.rotate(-Math.PI / 5);
    roundRect(g, -s, -s * 0.4, s * 2, s * 0.8, s * 0.16); g.stroke();
    for (let i = -2; i <= 2; i += 1) {
      g.beginPath(); g.moveTo(i * s * 0.36, -s * 0.4); g.lineTo(i * s * 0.36, -s * 0.1); g.stroke();
    }
    g.restore();
  },
  report(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    roundRect(g, cx - s * 0.95, cy - s, s * 1.9, s * 2, s * 0.16); g.stroke();
    g.fillStyle = color;
    for (const [bx, bh] of [[-0.5, 0.55], [0, 0.95], [0.5, 0.75]]) {
      g.beginPath();
      roundRect(g, cx + bx * s - s * 0.13, cy + s * 0.85 - bh * s, s * 0.26, bh * s, s * 0.08);
      g.fill();
    }
  },
  shield(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath();
    g.moveTo(cx, cy - s);
    g.lineTo(cx + s * 0.86, cy - s * 0.62);
    g.lineTo(cx + s * 0.86, cy + s * 0.18);
    g.quadraticCurveTo(cx + s * 0.8, cy + s * 0.85, cx, cy + s);
    g.quadraticCurveTo(cx - s * 0.8, cy + s * 0.85, cx - s * 0.86, cy + s * 0.18);
    g.lineTo(cx - s * 0.86, cy - s * 0.62);
    g.closePath();
    g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.32, cy + s * 0.02); g.lineTo(cx - s * 0.05, cy + s * 0.3); g.lineTo(cx + s * 0.4, cy - s * 0.28); g.stroke();
  },
  users(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.arc(cx - s * 0.45, cy - s * 0.4, s * 0.38, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx + s * 0.5, cy - s * 0.28, s * 0.3, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx - s * 0.45, cy + s * 0.95, s * 0.75, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
    g.beginPath(); g.arc(cx + s * 0.55, cy + s * 0.98, s * 0.56, Math.PI * 1.18, Math.PI * 1.82); g.stroke();
  },
  grid(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineJoin = "round";
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      roundRect(g, cx + dx * s * 0.52 - s * 0.36, cy + dy * s * 0.52 - s * 0.36, s * 0.72, s * 0.72, s * 0.16);
      g.stroke();
    }
  },
  home(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.moveTo(cx - s, cy); g.lineTo(cx, cy - s * 0.95); g.lineTo(cx + s, cy); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.72, cy - s * 0.05); g.lineTo(cx - s * 0.72, cy + s * 0.95); g.lineTo(cx + s * 0.72, cy + s * 0.95); g.lineTo(cx + s * 0.72, cy - s * 0.05); g.stroke();
  },
  pen(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath();
    g.moveTo(cx - s * 0.9, cy + s * 0.9);
    g.lineTo(cx - s * 0.6, cy + s * 0.05);
    g.lineTo(cx + s * 0.55, cy - s * 0.95);
    g.lineTo(cx + s * 0.95, cy - s * 0.55);
    g.lineTo(cx - s * 0.2, cy + s * 0.45);
    g.closePath();
    g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.9, cy + s * 0.9); g.lineTo(cx - s * 0.62, cy + s * 0.5); g.stroke();
  },
  checkCircle(g, cx, cy, s, color) {
    g.strokeStyle = color; g.lineWidth = 3.2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.arc(cx, cy, s, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(cx - s * 0.42, cy + s * 0.02); g.lineTo(cx - s * 0.08, cy + s * 0.38); g.lineTo(cx + s * 0.46, cy - s * 0.34); g.stroke();
  },
};

/* ---------------------------------------------------------------- page furniture */

function backdrop(g) {
  g.fillStyle = C.paper;
  g.fillRect(0, 0, W, H);
  // A very light dot grid: it reads as paper rather than flat colour, and does not fight the type.
  g.fillStyle = "rgba(20,125,111,0.10)";
  for (let x = 40; x < W; x += 56) {
    for (let y = 40; y < H; y += 56) {
      g.beginPath();
      g.arc(x, y, 1.15, 0, Math.PI * 2);
      g.fill();
    }
  }
  const glow = g.createRadialGradient(W - 260, 170, 40, W - 260, 170, 900);
  glow.addColorStop(0, "rgba(201,237,155,0.30)");
  glow.addColorStop(1, "rgba(201,237,155,0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, W, 1100);
}

function header(g, pageNumber, kicker, brandMark) {
  // Use the product's source SVG instead of recreating a second logo in the collateral.
  g.drawImage(brandMark, W - 96 - 74, 62, 74, 74);

  label(g, "نمره", W - 190, 100, { size: 38, weight: "Black", color: C.ink });
  label(g, kicker, W - 190, 130, { size: 20, weight: "Medium", color: C.muted });

  // Page marker on the left, with a hairline rule under the whole header.
  label(g, `${faDigits(pageNumber)} / ۰۲`, 96, 100, { size: 22, weight: "SemiBold", color: C.brand, align: "left" });
  g.strokeStyle = C.lineStrong;
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(96, 160);
  g.lineTo(W - 96, 160);
  g.stroke();
  // A short brand-coloured segment of the rule, so the header has an accent rather than a full line.
  g.strokeStyle = C.brand;
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(W - 96 - 220, 160);
  g.lineTo(W - 96, 160);
  g.stroke();
}

function footer(g, pageNumber) {
  g.strokeStyle = C.line;
  g.lineWidth = 1.4;
  g.beginPath();
  g.moveTo(96, H - 132);
  g.lineTo(W - 96, H - 132);
  g.stroke();
  label(g, "نمره — پلتفرم تصحیح برگه‌های امتحانی", 96, H - 92, { size: 19, weight: "Medium", color: C.muted, align: "left" });
  label(g, "پیش‌نویس هوش مصنوعی، تأیید نهایی با معلم", W - 96, H - 92, { size: 19, weight: "Medium", color: C.muted });
}

/** Section heading: a small numeral chip, the title, and an optional lead line. */
function sectionHead(g, x, y, index, title, lead) {
  const chipSize = 46;
  roundRect(g, x - chipSize, y - 34, chipSize, chipSize, 15);
  g.fillStyle = C.brandDeep;
  g.fill();
  label(g, String(index), x - chipSize + 15, y - 2, { size: 25, weight: "Black", color: C.lime });
  label(g, title, x - chipSize - 18, y + 2, { size: 40, weight: "ExtraBold", color: C.ink });
  if (lead) label(g, lead, x - chipSize - 18, y + 40, { size: 22, weight: "Medium", color: C.muted });
  return lead ? y + 78 : y + 46;
}

/* ---------------------------------------------------------------- page 1 */

function pageOne(brandMark) {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  backdrop(g);
  header(g, 1, "سامانهٔ تصحیح برگه‌های امتحانی", brandMark);

  const right = W - 96;
  const gutter = 96;
  const FOOTER_TOP = H - 132;
  let cursor = 0;
  const advance = (value) => {
    cursor = value;
    if (process.env.DEBUG_LAYOUT) console.log(`  cursor -> ${Math.round(cursor)}`);
    if (cursor > FOOTER_TOP - 30) console.warn(`  page 1: block ends at ${Math.round(cursor)}, past the footer at ${FOOTER_TOP}`);
  };

  /* Title block. A definition, not a slogan: what the system is, in one paragraph. */
  pill(g, "معرفی سامانه", right, 196, { size: 21, bg: C.mint, fg: C.brand });
  label(g, "نمره", right, 330, { size: 92, weight: "Black", color: C.ink });
  label(g, "سامانهٔ تصحیح برگه‌های امتحانی، از برگه تا کارنامه", right, 392, { size: 34, weight: "SemiBold", color: C.brand });
  paragraph(
    g,
    "«نمره» سامانه‌ای فارسی و راست‌به‌چپ برای مدیریت کلاس، ساخت آزمون، تصحیح برگه‌های امتحانی و تولید کارنامه است. خروجی تصحیح، پیش‌نویس است و نمرهٔ نهایی تنها پس از تأیید یا اصلاح معلم ثبت می‌شود.",
    right,
    462,
    1240,
    { size: 27, color: C.inkSoft, lineHeight: 1.82 },
  );

  /* The pipeline, right to left, with the output of each stage named. */
  const flow = [
    ["دریافت برگه", "عکس یا PDF", "scan"],
    ["بازخوانی", "پاسخ و هویت", "pen"],
    ["ارزیابی", "بارم و معیار", "ruler"],
    ["کارنامه", "چاپ · CSV · JSON", "report"],
  ];
  const bandY = 640;
  const bandH = 150;
  card(g, gutter, bandY, W - gutter * 2, bandH, { fill: C.brandDeep, stroke: null, radius: 28 });
  const cellW = (W - gutter * 2) / flow.length;
  flow.forEach(([title, sub, icon], index) => {
    const cellRight = W - gutter - cellW * index;
    const textRight = cellRight - 36;
    label(g, title, textRight, bandY + 66, { size: 27, weight: "Bold", color: "#ffffff" });
    label(g, sub, textRight, bandY + 102, { size: 19.5, weight: "Medium", color: C.mintStrong });
    const widest = Math.max(measure(g, title, 27, "Bold"), measure(g, sub, 19.5, "Medium"));
    ICONS[icon](g, textRight - widest - 28, bandY + bandH / 2 - 18, 23, C.lime);
    if (index < flow.length - 1) {
      const ax = cellRight - cellW;
      g.strokeStyle = "rgba(201,237,155,0.5)";
      g.lineWidth = 2.2;
      g.lineCap = "round";
      g.lineJoin = "round";
      g.beginPath();
      g.moveTo(ax + 12, bandY + bandH / 2 - 18);
      g.lineTo(ax - 12, bandY + bandH / 2 - 18);
      g.moveTo(ax - 4, bandY + bandH / 2 - 26);
      g.lineTo(ax - 12, bandY + bandH / 2 - 18);
      g.lineTo(ax - 4, bandY + bandH / 2 - 10);
      g.stroke();
    }
  });
  advance(bandY + bandH);

  /* ۱ — what the system does at each stage */
  cursor = sectionHead(g, right, bandY + bandH + 92, 1, "جریان کار", "چهار مرحله، با خروجی مشخص در هر مرحله");
  const steps = [
    ["دریافت برگه", "عکس یا PDF برگه، یک یا چند فایل برای یک دانش‌آموز. صفحات PDF در runtime نمره رندر می‌شوند و پیش‌نمایش صفحه‌به‌صفحه دارند.", "scan"],
    ["بازخوانی", "پاسخ‌ها، نام و مشخصات از روی خود برگه خوانده می‌شود. هویت با فهرست کلاس تطبیق داده می‌شود و در موارد مبهم کنار گذاشته می‌شود.", "userCheck"],
    ["ارزیابی", "هر سؤال با بارم و معیارهای همان آزمون سنجیده می‌شود؛ نمرهٔ جزئی، پاسخ جایگزین و خطای انتقالی نیز محاسبه می‌شود.", "ruler"],
    ["ثبت و کارنامه", "برای هر سؤال، نمره، شاهدِ صفحه و دلیل ارزیابی ثبت می‌شود. کارنامهٔ کلاس و گزارش سؤال‌به‌سؤال تولید می‌شود.", "report"],
  ];
  const stepGap = 24;
  const stepW = (W - gutter * 2 - stepGap) / 2;
  const stepH = 218;
  steps.forEach(([title, body], index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = right - stepW * (col + 1) - stepGap * col;
    const top = cursor + row * (stepH + stepGap);
    card(g, x, top, stepW, stepH, { radius: 24 });
    roundRect(g, x + stepW - 84, top + 28, 54, 54, 16);
    g.fillStyle = C.brandDeep;
    g.fill();
    label(g, String(index + 1), x + stepW - 84 + 19, top + 66, { size: 27, weight: "Black", color: C.lime });
    label(g, title, x + stepW - 100, top + 65, { size: 28, weight: "Bold", color: C.ink });
    paragraph(g, body, x + stepW - 28, top + 118, stepW - 56, { size: 21, color: C.muted, lineHeight: 1.82 });
  });
  advance(cursor + stepH * 2 + stepGap);

  /* ۲ — inputs and outputs, as a plain two-column reference list rather than cards */
  cursor = sectionHead(g, right, cursor + 84, 2, "ورودی‌ها و خروجی‌ها", "آنچه سامانه می‌پذیرد و آنچه تحویل می‌دهد");
  card(g, gutter, cursor, W - gutter * 2, 286, { radius: 24 });
  const inputs = [
    "برگهٔ دانش‌آموز: عکس یا PDF، یک یا چند فایل",
    "سؤال‌ها و کلید: عکس یا PDF، جدا از برگه",
    "پاسخنامهٔ تستی با گزینهٔ سیاه، پُر، هاشور یا علامت‌خورده",
    "فهرست کلاس: ورود دستی یا CSV / TSV",
  ];
  const outputs = [
    "کارنامهٔ کلاس: چاپ، CSV، JSON",
    "تحلیل سؤال‌به‌سؤال و گزارش عملکرد کلاس",
    "هشدار برگهٔ مفقود، پاسخ ناخوانا و نمرهٔ نیازمند بازبینی",
    "سابقهٔ اصلاح دستی، همراه با مقدار اولیهٔ هر نمره",
  ];
  const colW = (W - gutter * 2 - 96) / 2;
  const rightColX = right - 40;
  const leftColX = gutter + 40;
  label(g, "ورودی", rightColX, cursor + 52, { size: 22, weight: "Bold", color: C.brand });
  label(g, "خروجی", leftColX + colW, cursor + 52, { size: 22, weight: "Bold", color: C.brand });
  inputs.forEach((text, index) => {
    const y = cursor + 100 + index * 46;
    g.beginPath();
    g.arc(rightColX - 12, y - 7, 4.5, 0, Math.PI * 2);
    g.fillStyle = C.brand;
    g.fill();
    paragraph(g, text, rightColX - 28, y, colW - 34, { size: 20.5, color: C.inkSoft, lineHeight: 1.5 });
  });
  outputs.forEach((text, index) => {
    const y = cursor + 100 + index * 46;
    g.beginPath();
    g.arc(leftColX + colW - 12, y - 7, 4.5, 0, Math.PI * 2);
    g.fillStyle = C.blue;
    g.fill();
    paragraph(g, text, leftColX + colW - 28, y, colW - 34, { size: 20.5, color: C.inkSoft, lineHeight: 1.5 });
  });
  advance(cursor + 286);

  /*
   * A closing note rather than white space.
   *
   * The reference columns leave the page short of the footer; an empty band under a structured page
   * reads as a missing block. This states the two facts the rest of the page implies, in one line each.
   */
  // Centred in the space that is actually left, so the gap above and below it match.
  const noteY = Math.round((cursor + FOOTER_TOP - 96) / 2) - 59;
  card(g, gutter, noteY, W - gutter * 2, 118, { radius: 20, fill: C.mint, stroke: C.mintStrong, shadow: false });
  label(g, "هر آزمون به یک کلاس و یک کد یکتا متصل است.", right - 38, noteY + 50, { size: 21, weight: "SemiBold", color: C.brandDeep });
  label(g, "کارنامه برای همهٔ اعضای کلاس ساخته می‌شود و برگهٔ مفقود در آن مشخص است.", right - 38, noteY + 86, { size: 21, weight: "SemiBold", color: C.brandDeep });

  footer(g, 1);
  return canvas;
}

/* ---------------------------------------------------------------- page 2 */

function pageTwo(brandMark) {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  backdrop(g);
  header(g, 2, "روش ارزیابی، کنترل‌ها و محدودیت‌ها", brandMark);

  const right = W - 96;
  const gutter = 96;
  const FOOTER_TOP = H - 132;
  let cursor = 0;
  const advance = (value) => {
    cursor = value;
    if (process.env.DEBUG_LAYOUT) console.log(`  cursor -> ${Math.round(cursor)}`);
    if (cursor > FOOTER_TOP - 30) console.warn(`  page 2: block ends at ${Math.round(cursor)}, past the footer at ${FOOTER_TOP}`);
  };

  // No pill here: at this height it collided with the first section title. The header already
  // says what this page is about, so the page starts directly with its first section.
  cursor = 214;

  /* ۳ — how a score is produced */
  cursor = sectionHead(g, right, cursor, 3, "روش ارزیابی", "چگونه نمرهٔ پیشنهادی هر سؤال ساخته می‌شود");
  const method = [
    ["بارم و معیار", "برای هر سؤال، بارم و معیارهای نمره تعریف می‌شود؛ پاسخ جایگزین و نمرهٔ جزئی پذیرفته می‌شود.", "ruler", C.brand, C.mint],
    ["تطبیق قطعی تستی", "گزینه از روی برگه خوانده و با شماره یا برچسب همان سؤال تطبیق داده می‌شود؛ علامت چندگانه برای بازبینی متوقف می‌شود.", "checkCircle", C.blue, C.blueBg],
    ["بازمحاسبهٔ ایمن", "جمع نمره‌ها و سقف هر سؤال در runtime سامانه بازمحاسبه و محدود می‌شود؛ خطای انتقالی محاسباتی جدا محاسبه می‌شود.", "scale", C.violet, C.violetBg],
    ["ممیزی دوم", "در حالت‌های متعادل و دقیق، موارد پرچم‌دار یک بار دیگر ارزیابی می‌شوند و نتیجهٔ دوم ثبت می‌شود.", "scan", C.amber, C.amberBg],
  ];
  const gap = 22;
  const bw = (W - gutter * 2 - gap) / 2;
  const bh = 186;
  method.forEach(([title, body, icon, accent, tint], index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = right - bw * (col + 1) - gap * col;
    const top = cursor + row * (bh + gap);
    card(g, x, top, bw, bh, { radius: 24 });
    roundRect(g, x + bw - 88, top + 28, 58, 58, 17);
    g.fillStyle = tint;
    g.fill();
    ICONS[icon](g, x + bw - 59, top + 57, 17, accent);
    label(g, title, x + bw - 104, top + 70, { size: 27, weight: "Bold", color: C.ink });
    paragraph(g, body, x + bw - 30, top + 122, bw - 60, { size: 20.5, color: C.muted, lineHeight: 1.8 });
  });
  advance(cursor + bh * 2 + gap);

  /* ۴ — control: where the system stops instead of guessing */
  cursor = sectionHead(g, right, cursor + 70, 4, "کنترل و بازبینی", "مواردی که سامانه متوقف می‌شود و تصمیم را به معلم می‌سپارد");
  card(g, gutter, cursor, W - gutter * 2, 232, { radius: 24 });
  const stops = [
    "نام تکراری در کلاس یا تطبیق مبهم هویت",
    "ناسازگاری کلاس روی برگه با کلاس آزمون",
    "برگهٔ دوم برای دانش‌آموزی که برگه دارد",
    "پاسخ ناخوانا، علامت چندگانه یا خارج از محدوده",
    "اعتماد گزارش‌شده کمتر از آستانهٔ تعیین‌شده",
    "نمرهٔ نزدیک حد قبولی، برای بازبینی آگاهانه",
  ];
  const stopW = (W - gutter * 2 - 80) / 2;
  stops.forEach((text, index) => {
    const col = index % 3 < 1 ? 0 : 1;
    // Three per column: index 0,1,2 on the right, 3,4,5 on the left.
    const colIndex = index < 3 ? 0 : 1;
    const row = index % 3;
    const x = right - 40 - stopW * (colIndex + 1) - (colIndex ? 24 : 0);
    const y = cursor + 70 + row * 50;
    g.beginPath();
    g.arc(x + stopW - 10, y - 7, 4.5, 0, Math.PI * 2);
    g.fillStyle = C.amber;
    g.fill();
    paragraph(g, text, x + stopW - 26, y, stopW - 34, { size: 20.5, color: C.inkSoft, lineHeight: 1.5 });
  });
  label(g, "آستانهٔ ارجاع با معلم است و بین ۵۰ تا ۹۵ درصد قابل تنظیم است.", right - 40, cursor + 214, { size: 19.5, weight: "Medium", color: C.muted });
  advance(cursor + 232);

  /* ۵ — question types */
  cursor = sectionHead(g, right, cursor + 66, 5, "انواع سؤال", "ده نوع، با بارم مستقل برای هر سؤال");
  const types = ["تستی", "چندپاسخی", "درست / غلط", "جای‌خالی", "پاسخ کوتاه", "تشریحی", "محاسباتی", "شکل و نمودار", "جورکردن", "ترتیب‌دهی"];
  const perRow = 5;
  const chipGap = 15;
  const chipW = (W - gutter * 2 - chipGap * (perRow - 1)) / perRow;
  types.forEach((name, index) => {
    const col = index % perRow;
    const row = Math.floor(index / perRow);
    const x = right - chipW * (col + 1) - chipGap * col;
    const top = cursor + row * 80;
    card(g, x, top, chipW, 66, { radius: 18, shadow: false });
    g.beginPath();
    g.arc(x + chipW - 32, top + 33, 8, 0, Math.PI * 2);
    g.fillStyle = index % 3 === 0 ? C.brand : index % 3 === 1 ? C.blue : C.violet;
    g.fill();
    label(g, name, x + chipW - 52, top + 42, { size: 21.5, weight: "SemiBold", color: C.ink });
  });
  advance(cursor + 80 + 66);

  /* ۶ — roles and access */
  cursor = sectionHead(g, right, cursor + 64, 6, "نقش‌ها و دسترسی", "دسترسی بر پایهٔ نقش، در خود سامانه اعمال می‌شود");
  const roles = [
    ["مدیر", "کاربران، پیکربندی و سلامت سامانه، گزارش مصرف؛ محتوای برگه‌ها را نمی‌بیند.", "shield"],
    ["معلم", "کلاس، آزمون، تصحیح، بازبینی و تأیید نمره؛ تصمیم نهایی با اوست.", "pen"],
    ["کارشناس", "بازبینی نمرات و گزارش‌ها؛ بدون دسترسی به تنظیمات سامانه.", "grid"],
  ];
  const rw = (W - gutter * 2 - gap * 2) / 3;
  const rh = 160;
  roles.forEach(([title, body, icon], index) => {
    const x = right - rw * (index + 1) - gap * index;
    card(g, x, cursor, rw, rh, { radius: 22, fill: C.mint, stroke: C.mintStrong, shadow: false });
    ICONS[icon](g, x + rw - 42, cursor + 42, 15, C.brand);
    label(g, title, x + rw - 70, cursor + 50, { size: 25, weight: "Bold", color: C.brandDeep });
    paragraph(g, body, x + rw - 26, cursor + 96, rw - 52, { size: 20, color: C.inkSoft, lineHeight: 1.72 });
  });
  advance(cursor + rh);

  /* ۷ — data handling and the limits, side by side: the two questions a buyer asks in that order */
  cursor = sectionHead(g, right, cursor + 64, 7, "داده و محدودیت‌ها", "نگهداری داده، و آنچه سامانه انجام نمی‌دهد");
  const facts = [
    ["داده", "در نسخهٔ وب فایل‌ها روی سرور استقرار و در APK Android روی گوشی می‌مانند. در هر دو، محتوای لازم برای تصحیح به Provider پیکربندی‌شده ارسال می‌شود؛ ماندگاری سمت آن تابع همان سرویس است.", "home", C.brand, C.mint, C.mintStrong],
    ["محدودیت", "خروجی پیش‌نویس است و بدون تأیید معلم نمرهٔ نهایی محسوب نمی‌شود. کیفیت تصویر و خوانا بودن دست‌خط بر بازخوانی اثر دارد و موارد مشکوک به بازبینی می‌رود. دقت عددی تعهد نمی‌شود.", "scale", C.amber, C.amberBg, "#f0dcc0"],
  ];
  const fh = 190;
  facts.forEach(([title, body, icon, accent, tint, stroke], index) => {
    const x = right - bw * (index + 1) - gap * index;
    card(g, x, cursor, bw, fh, { radius: 24, fill: tint, stroke, shadow: false });
    ICONS[icon](g, x + bw - 44, cursor + 44, 16, accent);
    label(g, title, x + bw - 72, cursor + 53, { size: 26, weight: "Bold", color: index === 0 ? C.brandDeep : C.amber });
    paragraph(g, body, x + bw - 28, cursor + 100, bw - 56, { size: 20, color: C.inkSoft, lineHeight: 1.78 });
  });
  advance(cursor + fh);

  /* Closing, as a statement of scope rather than a slogan. */
  const qH = 150;
  const qY = FOOTER_TOP - 64 - qH;
  if (cursor > qY - 24) console.warn(`  page 2: last block ends at ${Math.round(cursor)}, the closing band starts at ${qY}`);
  card(g, gutter, qY, W - gutter * 2, qH, { fill: C.brandDeep, stroke: null, radius: 26 });
  paragraph(
    g,
    "خروجی سامانه پیش‌نویس است؛ نمرهٔ نهایی و هر تصمیم آموزشی با معلم است.",
    right - 40,
    qY + 62,
    W - gutter * 2 - 80,
    { size: 30, weight: "SemiBold", color: "#ffffff", lineHeight: 1.5 },
  );
  paragraph(
    g,
    "کارنامهٔ کلاس، گزارش سؤال‌به‌سؤال و سابقهٔ تغییرات برای بررسی بعدی در دسترس می‌ماند.",
    right - 40,
    qY + 108,
    W - gutter * 2 - 80,
    { size: 21, weight: "Regular", color: C.mintStrong, lineHeight: 1.5 },
  );

  footer(g, 2);
  return canvas;
}

/* ---------------------------------------------------------------- output */

(async () => {
  const brandMark = await loadImage(BRAND_MARK);
  const outputs = [];
  const pages = [pageOne(brandMark), pageTwo(brandMark)];
  pages.forEach((canvas, index) => {
    const png = canvas.toBuffer("image/png");
    const file = path.join(HERE, `nomreh-infographic-${index + 1}.png`);
    fs.writeFileSync(file, png);
    outputs.push({ file, bytes: png.length });
    console.log(`${path.basename(file)}  ${(png.length / 1024).toFixed(0)} KB`);
  });

  /* A two-page PDF that embeds the same images, so the deliverable prints as one document. */
  const { PDFDocument, rgb } = require("pdf-lib");
  const doc = await PDFDocument.create();
  doc.setTitle("نمره — پلتفرم تصحیح برگه‌های امتحانی");
  doc.setAuthor("نمره");
  doc.setSubject("معرفی پلتفرم");
  // A4 portrait in points, into which the images fit exactly.
  const pageW = 595.28;
  const pageH = 841.89;
  for (const { file } of outputs) {
    const image = await doc.embedPng(fs.readFileSync(file));
    const page = doc.addPage([pageW, pageH]);
    page.drawRectangle({ x: 0, y: 0, width: pageW, height: pageH, color: rgb(0.969, 0.973, 0.957) });
    page.drawImage(image, { x: 0, y: 0, width: pageW, height: pageH });
  }
  const pdf = await doc.save();
  const pdfFile = path.join(HERE, "nomreh-infographic.pdf");
  fs.writeFileSync(pdfFile, pdf);
  console.log(`nomreh-infographic.pdf  ${(pdf.length / 1024).toFixed(0)} KB`);
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
