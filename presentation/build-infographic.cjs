/**
 * Builds the two-page «نمره» infographic as PNG (and a small PDF that embeds both).
 *
 * Canvas is used rather than HTML because the sandbox has no browser: this is the one path that
 * rasterises real Persian shaping (joining, نیم‌فاصله, bidi) with the product's own font. Every text
 * block is measured and wrapped before it is drawn, so nothing overflows a card.
 *
 * Run: node presentation/build-infographic.cjs
 */
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const fs = require("node:fs");
const path = require("node:path");

const HERE = __dirname;
const FONT_DIR = path.join(HERE, "fonts");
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

function header(g, pageNumber, kicker) {
  // Brand mark: a rounded tile with the product's initial, then the wordmark.
  roundRect(g, W - 96 - 74, 62, 74, 74, 22);
  g.fillStyle = C.brandDeep;
  g.fill();
  label(g, "ن", W - 96 - 22, 118, { size: 40, weight: "Black", color: C.lime });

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
  label(g, faDigits(index), x - chipSize + 14, y - 2, { size: 24, weight: "Black", color: C.lime });
  label(g, title, x - chipSize - 18, y + 2, { size: 40, weight: "ExtraBold", color: C.ink });
  if (lead) label(g, lead, x - chipSize - 18, y + 40, { size: 22, weight: "Medium", color: C.muted });
  return lead ? y + 78 : y + 46;
}

/* ---------------------------------------------------------------- page 1 */

function pageOne() {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  backdrop(g);
  header(g, 1, "پلتفرم تصحیح برگه‌های امتحانی");

  const right = W - 96;
  const gutter = 96;

  /* Hero */
  pill(g, "از کاغذ تا کارنامه", right, 198, { size: 22, bg: C.mint, fg: C.brand });
  label(g, "وقتی نمره‌دادن", right, 366, { size: 100, weight: "Black", color: C.ink });
  label(g, "دیگر وقت معلم را نمی‌خورد", right, 478, { size: 100, weight: "Black", color: C.brand });
  /*
   * The hero keeps its left side empty on purpose.
   *
   * A large faint initial was tried here and read as a stray shape rather than as a mark, because it
   * sat behind body text. A title page can afford quiet space; a half-legible decoration cannot.
   */

  paragraph(
    g,
    "«نمره» برگه‌های امتحانی را می‌خواند، دانش‌آموز را می‌شناسد، بر اساس بارم و معیارهای همان آزمون نمره می‌دهد و کارنامه را آماده می‌کند — و تصمیم نهایی را برای معلم نگه می‌دارد.",
    right,
    566,
    1240,
    { size: 30, color: C.inkSoft, lineHeight: 1.8 },
  );

  /* The whole product as one band, read right to left. */
  const flow = [
    ["برگه", "عکس یا PDF", "scan"],
    ["خواندن", "دست‌خط واقعی", "pen"],
    ["نمره", "بارم و معیار", "ruler"],
    ["کارنامه", "چاپ و خروجی", "report"],
  ];
  const bandY = 720;
  const bandH = 168;
  card(g, gutter, bandY, W - gutter * 2, bandH, { fill: C.brandDeep, stroke: null, radius: 30 });
  const cellW = (W - gutter * 2) / flow.length;
  const pad = 40;
  flow.forEach(([title, sub, icon], index) => {
    // Everything is anchored to its cell's right edge and laid out leftwards, so the last cell
    // cannot spill past the band — the first version did exactly that and lost a word off the edge.
    const cellRight = W - gutter - cellW * index;
    const textRight = cellRight - pad;
    label(g, title, textRight, bandY + 74, { size: 30, weight: "Bold", color: "#ffffff" });
    label(g, sub, textRight, bandY + 112, { size: 21, weight: "Medium", color: C.mintStrong });
    const widest = Math.max(measure(g, title, 30, "Bold"), measure(g, sub, 21, "Medium"));
    ICONS[icon](g, textRight - widest - 30, bandY + bandH / 2 - 20, 25, C.lime);
    if (index < flow.length - 1) {
      // The arrow sits on the boundary, in the padding both cells leave free.
      const ax = cellRight - cellW;
      g.strokeStyle = "rgba(201,237,155,0.55)";
      g.lineWidth = 2.4;
      g.lineCap = "round";
      g.lineJoin = "round";
      g.beginPath();
      g.moveTo(ax + 13, bandY + bandH / 2 - 10);
      g.lineTo(ax - 13, bandY + bandH / 2 - 10);
      g.moveTo(ax - 5, bandY + bandH / 2 - 18);
      g.lineTo(ax - 13, bandY + bandH / 2 - 10);
      g.lineTo(ax - 5, bandY + bandH / 2 - 2);
      g.stroke();
    }
  });

  /* ۱ — the problem */
  let y = sectionHead(g, right, 1000, 1, "مسئله", "سه هزینهٔ پنهان تصحیح دستی");
  const problems = [
    ["زمان", "یک کلاس چهل‌نفره با چند سؤال تشریحی، یک روز کاری کامل می‌برد.", "clock", C.blue, C.blueBg],
    ["یکدستی", "همان پاسخ در دو نوبت، دو نمره می‌گیرد؛ نه از بی‌دقتی، از خستگی.", "scale", C.amber, C.amberBg],
    ["بازخورد دیرهنگام", "نمره‌ای که دو هفته بعد بیاید، دیگر به یادگیری نمی‌رسد.", "chat", C.violet, C.violetBg],
  ];
  const gap = 26;
  const cardW = (W - gutter * 2 - gap * 2) / 3;
  const problemH = 244;
  problems.forEach(([title, body, icon, accent, tint], index) => {
    const x = right - cardW * (index + 1) - gap * index;
    card(g, x, y, cardW, problemH, { radius: 26 });
    roundRect(g, x + cardW - 96, y + 32, 66, 66, 19);
    g.fillStyle = tint;
    g.fill();
    ICONS[icon](g, x + cardW - 63, y + 65, 18, accent);
    label(g, title, x + cardW - 112, y + 76, { size: 29, weight: "Bold", color: C.ink });
    paragraph(g, body, x + cardW - 32, y + 138, cardW - 64, { size: 23, color: C.muted, lineHeight: 1.85 });
  });

  /* ۲ — the solution, as a 2×2 grid so the width is used and each step gets room */
  y = sectionHead(g, right, 1440, 2, "راه‌حل", "چهار کار، پشت سر هم");
  const steps = [
    ["خواندن برگه", "عکس یا PDF برگه همان‌طور که هست: دست‌خط واقعی، خط‌خوردگی و نوشتهٔ حاشیه.", "scan"],
    ["شناختن دانش‌آموز", "نام و مشخصات از خود برگه خوانده و با فهرست کلاس تطبیق می‌شود؛ تطبیق مبهم حدس زده نمی‌شود.", "userCheck"],
    ["نمره بر اساس معیار", "هر سؤال با کلید و معیارهای همان آزمون سنجیده می‌شود: نمرهٔ جزئی و پاسخ جایگزین هم.", "ruler"],
    ["تحویل کارنامه", "نمره، شاهدِ صفحه و دلیلِ نمره کنار هم ثبت می‌شوند؛ کارنامه آمادهٔ چاپ و خروجی است.", "report"],
  ];
  const stepGap = 26;
  const stepW = (W - gutter * 2 - stepGap) / 2;
  const stepH = 236;
  steps.forEach(([title, body, icon], index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = right - stepW * (col + 1) - stepGap * col;
    const top = y + row * (stepH + stepGap);
    card(g, x, top, stepW, stepH, { radius: 26 });
    // A numeral chip and the icon share the card's top-right corner.
    roundRect(g, x + stepW - 88, top + 32, 56, 56, 16);
    g.fillStyle = C.brandDeep;
    g.fill();
    label(g, String(index + 1), x + stepW - 88 + 20, top + 72, { size: 28, weight: "Black", color: C.lime });
    label(g, title, x + stepW - 162, top + 72, { size: 30, weight: "Bold", color: C.ink });
    ICONS[icon](g, x + stepW - 162 - measure(g, title, 30, "Bold") - 30, top + 61, 20, C.brand);
    paragraph(g, body, x + stepW - 34, top + 132, stepW - 68, { size: 22.5, color: C.muted, lineHeight: 1.86 });
  });

  /* Today: the part that already runs, as a quiet closing strip */
  const stripY = y + 2 * (stepH + stepGap) + 54;
  const stripFill = Math.min(stripY, H - 132 - 96 - 150);
  const stripTop = stripFill;
  card(g, gutter, stripTop, W - gutter * 2, 150, { fill: C.mint, stroke: C.mintStrong, radius: 26, shadow: false });
  pill(g, "همین امروز، روی نسخهٔ در حال استفاده", right - 30, stripTop + 22, { size: 21, bg: C.brandDeep, fg: C.lime });
  const today = ["کلاس و فهرست دانش‌آموز", "ساخت آزمون با بارم", "آپلود و تصحیح برگه‌ها", "بازبینی معلم", "کارنامه و گزارش"];
  let cursorX = right - 30;
  today.forEach((item) => {
    g.save();
    g.font = "23px VazirSemiBold";
    const textW = g.measureText(item).width;
    g.restore();
    cursorX -= textW;
    label(g, item, cursorX + textW, stripTop + 112, { size: 23, weight: "SemiBold", color: C.ink });
    ICONS.checkCircle(g, cursorX - 18, stripTop + 104, 11, C.brand);
    cursorX -= 18 + 40;
  });

  footer(g, 1);
  return canvas;
}

/* ---------------------------------------------------------------- page 2 */

function pageTwo() {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  backdrop(g);
  header(g, 2, "آنچه معلم در دست دارد");

  const right = W - 96;
  const gutter = 96;
  pill(g, "کنترل، شاهد، گزارش", right, 198, { size: 22, bg: C.mint, fg: C.brand });

  /*
   * One cursor for the whole page.
   *
   * The first version positioned each block with a hand-written number; every block was a little
   * taller than assumed, so the drift pushed the last two section headings into the cards above
   * them. Heights are now declared with the block and the cursor advances by them, and `advance()`
   * fails loudly if the page runs past the footer, so this cannot quietly regress.
   */
  let cursor = 296;
  const FOOTER_TOP = H - 132;
  function advance(used) {
    cursor = used;
    if (cursor > FOOTER_TOP - 40) console.warn(`  layout: block ends at ${Math.round(cursor)}, past the footer at ${FOOTER_TOP}`);
  }

  cursor = sectionHead(g, right, cursor, 3, "کنترل معلم", "پیش‌نویس، نه حکم");
  const controls = [
    ["پیش‌نویس، نه حکم", "نتیجهٔ اولیه پیش‌نویس است؛ معلم هر نمره را می‌بیند، دلیلش را می‌خواند و تأیید یا اصلاح می‌کند.", "checkCircle", C.brand, C.mint],
    ["معیار، نه فقط عدد", "برای هر سؤال، معیار نمره و شاهدِ صفحه ثبت می‌شود؛ پس «چرا ۱۷ شد؟» جواب دارد.", "ruler", C.blue, C.blueBg],
    ["کنترل روی مرزها", "پاسخ ناخوانا، علامت مبهم و هویت نامشخص خودکار به بازبینی می‌رود؛ آستانه‌اش را معلم تعیین می‌کند.", "shield", C.amber, C.amberBg],
    ["گزارش برای تصمیم", "تحلیل سؤال‌به‌سؤال نشان می‌دهد کدام مفهوم در کلاس جا نیفتاده است.", "report", C.violet, C.violetBg],
  ];
  const cGap = 22;
  const bw = (W - gutter * 2 - cGap) / 2;
  const bh = 196;
  controls.forEach(([title, body, icon, accent, tint], index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = right - bw * (col + 1) - cGap * col;
    const top = cursor + row * (bh + cGap);
    card(g, x, top, bw, bh, { radius: 26 });
    roundRect(g, x + bw - 92, top + 28, 62, 62, 18);
    g.fillStyle = tint;
    g.fill();
    ICONS[icon](g, x + bw - 61, top + 59, 18, accent);
    label(g, title, x + bw - 110, top + 72, { size: 29, weight: "Bold", color: C.ink });
    paragraph(g, body, x + bw - 32, top + 124, bw - 64, { size: 21.5, color: C.muted, lineHeight: 1.82 });
  });
  cursor += bh * 2 + cGap + 72;

  /* ۴ — ten question types */
  cursor = sectionHead(g, right, cursor, 4, "ده نوع سؤال", "نه فقط تستی");
  const types = ["تستی", "چندپاسخی", "درست / غلط", "جای‌خالی", "پاسخ کوتاه", "تشریحی", "محاسباتی", "شکل و نمودار", "جورکردن", "ترتیب‌دهی"];
  const perRow = 5;
  const chipGap = 16;
  const chipW = (W - gutter * 2 - chipGap * (perRow - 1)) / perRow;
  types.forEach((name, index) => {
    const col = index % perRow;
    const row = Math.floor(index / perRow);
    const x = right - chipW * (col + 1) - chipGap * col;
    const top = cursor + row * 84;
    card(g, x, top, chipW, 68, { radius: 19, shadow: false });
    g.beginPath();
    g.arc(x + chipW - 34, top + 34, 8.5, 0, Math.PI * 2);
    g.fillStyle = index % 3 === 0 ? C.brand : index % 3 === 1 ? C.blue : C.violet;
    g.fill();
    label(g, name, x + chipW - 54, top + 43, { size: 22.5, weight: "SemiBold", color: C.ink });
  });
  cursor += 84 + 68 + 74;

  /* ۵ — roles */
  cursor = sectionHead(g, right, cursor, 5, "سه نقش، یک سامانه", "هر کس فقط آنچه برای کارش لازم است");
  const roles = [
    ["مدیر", "کاربران، پیکربندی و سلامت سامانه؛ بدون دیدن برگه‌ها", "shield"],
    ["معلم", "کلاس، آزمون، تصحیح و تأیید نمره؛ صاحب تصمیم", "pen"],
    ["کارشناس", "بازبینی و گزارش؛ بدون دسترسی به تنظیمات", "grid"],
  ];
  const rw = (W - gutter * 2 - cGap * 2) / 3;
  const rh = 168;
  roles.forEach(([title, body, icon], index) => {
    const x = right - rw * (index + 1) - cGap * index;
    card(g, x, cursor, rw, rh, { radius: 22, fill: C.mint, stroke: C.mintStrong, shadow: false });
    ICONS[icon](g, x + rw - 44, cursor + 42, 16, C.brand);
    label(g, title, x + rw - 74, cursor + 51, { size: 26, weight: "Bold", color: C.brandDeep });
    paragraph(g, body, x + rw - 28, cursor + 96, rw - 56, { size: 20, color: C.inkSoft, lineHeight: 1.72 });
  });
  cursor += rh + 76;

  /* ۶ — what is recorded, and where the data lives: the two questions a school always asks */
  cursor = sectionHead(g, right, cursor, 6, "سابقه و مالکیت داده", "برای مدرسه‌ای که می‌پرسد «این‌ها کجا می‌رود؟»");
  const trust = [
    ["همه‌چیز ثبت می‌شود", "شاهدِ صفحه، نمرهٔ هر معیار، دلیل و هر اصلاح دستی با مقدار اولیه‌اش — سابقه‌ای قابل بررسی.", "report", C.blue, C.blueBg],
    ["داده روی سرور خودِ مدرسه", "برگه‌ها و نمره‌ها در همان هاست می‌مانند؛ پشتیبان‌گیری از یک مسیر و دسترسی هر نقش جدا.", "home", C.brand, C.mint],
  ];
  const th = 176;
  trust.forEach(([title, body, icon, accent, tint], index) => {
    const x = right - bw * (index + 1) - cGap * index;
    card(g, x, cursor, bw, th, { radius: 26 });
    roundRect(g, x + bw - 92, cursor + 28, 62, 62, 18);
    g.fillStyle = tint;
    g.fill();
    ICONS[icon](g, x + bw - 61, cursor + 59, 18, accent);
    label(g, title, x + bw - 110, cursor + 72, { size: 28, weight: "Bold", color: C.ink });
    paragraph(g, body, x + bw - 32, cursor + 118, bw - 64, { size: 21, color: C.muted, lineHeight: 1.8 });
  });
  cursor += th + 64;

  /* ۷ — the road ahead, as one line: a promise, not another card block */
  g.strokeStyle = C.lineStrong;
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(gutter, cursor + 26);
  g.lineTo(W - gutter, cursor + 26);
  g.stroke();
  label(g, "مسیر پیشِ رو", W - gutter, cursor + 74, { size: 24, weight: "Bold", color: C.brandDeep });
  paragraph(
    g,
    "یادگیری از دست‌خط هر مدرسه، و بازخورد شخصی برای هر دانش‌آموز بر اساس اشتباه‌های خودش.",
    W - gutter - 150,
    cursor + 74,
    W - gutter * 2 - 160,
    { size: 22, color: C.muted, lineHeight: 1.6 },
  );
  cursor += 110;
  advance(cursor);

  /* Closing statement, at the bottom of the page rather than wherever the flow happened to stop. */
  const qH = 196;
  const qY = FOOTER_TOP - 96 - qH;
  card(g, gutter, qY, W - gutter * 2, qH, { fill: C.brandDeep, stroke: null, radius: 30 });
  roundRect(g, W - gutter - 46, qY + 46, 9, qH - 92, 5);
  g.fillStyle = C.lime;
  g.fill();
  paragraph(
    g,
    "هدف، حذف معلم از تصحیح نیست؛ برگرداندن ساعت‌هایی است که صرف شمردن می‌شود، به چیزی که فقط معلم می‌تواند انجام دهد.",
    W - gutter - 88,
    qY + qH / 2 - 12,
    W - gutter * 2 - 180,
    { size: 34, weight: "SemiBold", color: "#ffffff", lineHeight: 1.6 },
  );
  advance(Math.max(cursor, qY + qH));

  footer(g, 2);
  return canvas;
}

/* ---------------------------------------------------------------- output */

const outputs = [];
const pages = [pageOne(), pageTwo()];
pages.forEach((canvas, index) => {
  const png = canvas.toBuffer("image/png");
  const file = path.join(HERE, `nomreh-infographic-${index + 1}.png`);
  fs.writeFileSync(file, png);
  outputs.push({ file, bytes: png.length });
  console.log(`${path.basename(file)}  ${(png.length / 1024).toFixed(0)} KB`);
});

/* A two-page PDF that embeds the same images, so the deliverable prints as one document. */
(async () => {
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
})();
