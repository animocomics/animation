/**
 * Draws figures of the teacher workspace, filled with sample data.
 *
 * READ THIS BEFORE USING THEM IN A TALK
 * -------------------------------------
 * These are *reconstructions*, not screenshots. The sandbox this was built in has no browser — Chromium
 * needs libnss3/libnspr4 and the Debian mirrors are unreachable — so the real pages could not be
 * photographed. Every figure therefore carries a visible "بازسازی" badge and a caption saying so.
 *
 * What is faithful: the labels, the order of information and the numbers come from the product itself —
 * the UI strings were read out of the components, and the data is the same set seeded by
 * `tools/demo-data.ts`, which writes through the application's own storage layer. What is not faithful
 * is pixel-level identity: spacing, colours and iconography are an approximation of the real screens.
 *
 * If you can run one command on a machine with a browser, replace these with real captures:
 *   node tools/capture-screenshots.cjs      (see that file's header for what it needs)
 *
 * Run: node presentation/build-ui-figures.cjs
 */
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const fs = require("node:fs");
const path = require("node:path");

const HERE = __dirname;
const FONT_DIR = path.join(HERE, "fonts");
for (const weight of ["Regular", "Medium", "SemiBold", "Bold", "ExtraBold", "Black"]) {
  GlobalFonts.registerFromPath(path.join(FONT_DIR, `Vazirmatn-${weight}.ttf`), `Vazir${weight}`);
}

/* The product's own palette, read from app/globals.css. */
const C = {
  bg: "#f5f7f4",
  surface: "#ffffff",
  surfaceSoft: "#f8faf8",
  ink: "#18332f",
  muted: "#74827e",
  line: "#e3e9e5",
  lineStrong: "#d4ddd8",
  brand: "#147d6f",
  brandDark: "#123e37",
  brandDeep: "#0d322d",
  mint: "#e4f4ed",
  mintStrong: "#bce6d5",
  lime: "#c7ed9c",
  amber: "#b66a18",
  amberBg: "#fff4df",
  red: "#bc514f",
  redBg: "#fff0ee",
  blue: "#41739f",
  blueBg: "#edf5fc",
  violet: "#7765a7",
  violetBg: "#f1eef9",
};

/* App shell measurements. 1440×900 at 2× is the reference capture size. */
const W = 2880;
/* A footer margin is part of the frame: the honesty badge lives there, on every figure. */
const H = 1680;

/* ------------------------------------------------------------------ primitives */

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

function text(g, content, x, y, options = {}) {
  const { size = 26, weight = "Regular", color = C.ink, align = "right", dir = "rtl" } = options;
  g.save();
  g.direction = dir;
  g.textAlign = align;
  g.textBaseline = "alphabetic";
  g.fillStyle = color;
  g.font = `${size}px Vazir${weight}`;
  g.fillText(content, x, y);
  g.restore();
}

function measure(g, content, size, weight = "Regular") {
  g.save();
  g.font = `${size}px Vazir${weight}`;
  const width = g.measureText(content).width;
  g.restore();
  return width;
}

function wrap(g, content, maxWidth, font) {
  g.save();
  g.font = font;
  const words = content.split(" ");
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
  return lines;
}

function paragraph(g, content, x, y, maxWidth, options = {}) {
  const { size = 22, weight = "Regular", color = C.muted, lineHeight = 1.75 } = options;
  const font = `${size}px Vazir${weight}`;
  const lines = wrap(g, content, maxWidth, font);
  g.save();
  g.direction = "rtl";
  g.textAlign = "right";
  g.textBaseline = "alphabetic";
  g.fillStyle = color;
  g.font = font;
  let cursor = y;
  for (const line of lines) {
    g.fillText(line, x, cursor);
    cursor += size * lineHeight;
  }
  g.restore();
  return cursor;
}

const fa = (value) => String(value).replace(/[0-9]/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);

function badge(g, content, x, y, options = {}) {
  const { size = 21, weight = "SemiBold", bg = C.mint, fg = C.brand, padX = 18, padY = 9 } = options;
  g.save();
  g.font = `${size}px Vazir${weight}`;
  const width = g.measureText(content).width + padX * 2;
  const height = size + padY * 2;
  roundRect(g, x - width, y, width, height, height / 2);
  g.fillStyle = bg;
  g.fill();
  g.direction = "rtl";
  g.textAlign = "right";
  g.textBaseline = "middle";
  g.fillStyle = fg;
  g.fillText(content, x - padX, y + height / 2 + 1);
  g.restore();
  return { width, height };
}

function icon(g, name, cx, cy, s, color) {
  g.save();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = Math.max(2, s * 0.16);
  g.lineCap = "round";
  g.lineJoin = "round";
  switch (name) {
    case "dashboard":
      for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        roundRect(g, cx + dx * s * 0.5 - s * 0.34, cy + dy * s * 0.5 - s * 0.34, s * 0.68, s * 0.68, s * 0.16);
        g.stroke();
      }
      break;
    case "users":
      g.beginPath(); g.arc(cx - s * 0.3, cy - s * 0.4, s * 0.36, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.arc(cx - s * 0.3, cy + s * 0.95, s * 0.72, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
      g.beginPath(); g.arc(cx + s * 0.55, cy - s * 0.2, s * 0.28, 0, Math.PI * 2); g.stroke();
      break;
    case "stack":
      for (let index = 0; index < 3; index += 1) {
        roundRect(g, cx - s * 0.8, cy - s * 0.7 + index * s * 0.5, s * 1.6, s * 0.75, s * 0.14);
        g.stroke();
      }
      break;
    case "sparkles":
      g.beginPath();
      g.moveTo(cx, cy - s);
      g.lineTo(cx + s * 0.28, cy - s * 0.28);
      g.lineTo(cx + s, cy);
      g.lineTo(cx + s * 0.28, cy + s * 0.28);
      g.lineTo(cx, cy + s);
      g.lineTo(cx - s * 0.28, cy + s * 0.28);
      g.lineTo(cx - s, cy);
      g.lineTo(cx - s * 0.28, cy - s * 0.28);
      g.closePath();
      g.stroke();
      break;
    case "clipboard":
      roundRect(g, cx - s * 0.75, cy - s * 0.85, s * 1.5, s * 1.9, s * 0.2);
      g.stroke();
      g.beginPath(); g.moveTo(cx - s * 0.28, cy - s * 0.1); g.lineTo(cx - s * 0.05, cy + s * 0.2); g.lineTo(cx + s * 0.4, cy - s * 0.35); g.stroke();
      break;
    case "chart":
      roundRect(g, cx - s * 0.9, cy - s, s * 1.8, s * 2, s * 0.18);
      g.stroke();
      for (const [dx, h] of [[-0.4, 0.5], [0, 0.9], [0.4, 0.68]]) {
        g.beginPath();
        roundRect(g, cx + dx * s - s * 0.11, cy + s * 0.75 - h * s, s * 0.22, h * s, s * 0.06);
        g.fill();
      }
      break;
    case "pen":
      g.beginPath();
      g.moveTo(cx - s * 0.8, cy + s * 0.8);
      g.lineTo(cx - s * 0.5, cy + s * 0.05);
      g.lineTo(cx + s * 0.5, cy - s * 0.85);
      g.lineTo(cx + s * 0.85, cy - s * 0.5);
      g.lineTo(cx - s * 0.15, cy + s * 0.4);
      g.closePath();
      g.stroke();
      break;
    case "shield":
      g.beginPath();
      g.moveTo(cx, cy - s);
      g.lineTo(cx + s * 0.85, cy - s * 0.6);
      g.lineTo(cx + s * 0.85, cy + s * 0.2);
      g.quadraticCurveTo(cx + s * 0.8, cy + s * 0.85, cx, cy + s);
      g.quadraticCurveTo(cx - s * 0.8, cy + s * 0.85, cx - s * 0.85, cy + s * 0.2);
      g.lineTo(cx - s * 0.85, cy - s * 0.6);
      g.closePath();
      g.stroke();
      break;
    case "gear":
      g.beginPath(); g.arc(cx, cy, s * 0.42, 0, Math.PI * 2); g.stroke();
      for (let index = 0; index < 8; index += 1) {
        const angle = (index / 8) * Math.PI * 2;
        g.beginPath();
        g.moveTo(cx + Math.cos(angle) * s * 0.62, cy + Math.sin(angle) * s * 0.62);
        g.lineTo(cx + Math.cos(angle) * s * 0.95, cy + Math.sin(angle) * s * 0.95);
        g.stroke();
      }
      break;
    case "clock":
      g.beginPath(); g.arc(cx, cy, s * 0.95, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(cx, cy - s * 0.5); g.lineTo(cx, cy); g.lineTo(cx + s * 0.4, cy + s * 0.25); g.stroke();
      break;
    case "search":
      g.beginPath(); g.arc(cx - s * 0.15, cy - s * 0.15, s * 0.62, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(cx + s * 0.3, cy + s * 0.3); g.lineTo(cx + s * 0.9, cy + s * 0.9); g.stroke();
      break;
    case "bell":
      g.beginPath();
      g.moveTo(cx - s * 0.75, cy + s * 0.45);
      g.quadraticCurveTo(cx - s * 0.5, cy + s * 0.2, cx - s * 0.5, cy - s * 0.35);
      g.quadraticCurveTo(cx, cy - s * 0.95, cx + s * 0.5, cy - s * 0.35);
      g.quadraticCurveTo(cx + s * 0.5, cy + s * 0.2, cx + s * 0.75, cy + s * 0.45);
      g.closePath();
      g.stroke();
      g.beginPath(); g.arc(cx, cy + s * 0.75, s * 0.2, 0, Math.PI); g.stroke();
      break;
    case "arrow":
      g.beginPath(); g.moveTo(cx + s * 0.6, cy); g.lineTo(cx - s * 0.6, cy); g.stroke();
      break;
    default:
      break;
  }
  g.restore();
}

/* ------------------------------------------------------------------ app shell */

/**
 * The frame every figure sits in: sidebar, top bar, and a reconstruction badge.
 * The badge is deliberately impossible to miss — the figure must never be mistaken for a capture.
 */
function shell(g, { title, subtitle, navActive, user = "معلم نمونه", role = "فضای شخصی معلم" }) {
  g.fillStyle = C.bg;
  g.fillRect(0, 0, W, H);

  const sideWidth = 300;
  const sideX = W - sideWidth;

  /* Sidebar */
  g.fillStyle = C.brandDeep;
  g.fillRect(sideX, 0, sideWidth, H);

  // Brand: tile + wordmark
  roundRect(g, sideX + sideWidth - 96 - 62, 44, 62, 62, 18);
  g.fillStyle = C.lime;
  g.fill();
  text(g, "ن", sideX + sideWidth - 96 - 20, 92, { size: 34, weight: "Black", color: C.brandDeep });
  text(g, "نمره", sideX + sideWidth - 178, 76, { size: 32, weight: "Black", color: "#ffffff" });
  text(g, "تصحیح برگه‌های امتحانی", sideX + sideWidth - 178, 106, { size: 18, weight: "Medium", color: C.mintStrong });

  const nav = [
    ["dashboard", "داشبورد"],
    ["users", "کلاس‌ها و دانش‌آموزان"],
    ["stack", "آزمون‌های من"],
    ["sparkles", "آزمون جدید"],
    ["clipboard", "بازبینی نمرات"],
    ["chart", "گزارش و تحلیل"],
  ];
  let navY = 190;
  nav.forEach(([iconName, label]) => {
    const active = label === navActive;
    if (active) {
      roundRect(g, sideX + 20, navY - 32, sideWidth - 40, 62, 16);
      g.fillStyle = "rgba(199,237,156,0.16)";
      g.fill();
    }
    icon(g, iconName, sideX + sideWidth - 62, navY, 17, active ? C.lime : "rgba(228,244,237,0.72)");
    text(g, label, sideX + sideWidth - 90, navY + 9, { size: 24, weight: active ? "Bold" : "Medium", color: active ? "#ffffff" : "rgba(228,244,237,0.86)" });
    navY += 76;
  });

  /* User card at the foot of the sidebar */
  roundRect(g, sideX + 20, H - 148, sideWidth - 40, 108, 18);
  g.fillStyle = "rgba(255,255,255,0.07)";
  g.fill();
  g.beginPath();
  g.arc(sideX + sideWidth - 82, H - 94, 26, 0, Math.PI * 2);
  g.fillStyle = C.mintStrong;
  g.fill();
  text(g, user, sideX + sideWidth - 124, H - 108, { size: 22, weight: "Bold", color: "#ffffff" });
  text(g, role, sideX + sideWidth - 124, H - 76, { size: 18, weight: "Medium", color: C.mintStrong });

  /* Top bar */
  g.fillStyle = C.surface;
  g.fillRect(0, 0, sideX, 108);
  g.strokeStyle = C.line;
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(0, 108); g.lineTo(sideX, 108); g.stroke();

  text(g, title, sideX - 48, 54, { size: 30, weight: "Bold", color: C.ink });
  if (subtitle) text(g, subtitle, sideX - 48, 88, { size: 19, weight: "Medium", color: C.muted });

  // Status, notifications, avatar
  badge(g, "سرویس متصل است", sideX - 400, 34, { size: 18, bg: C.mint, fg: C.brand });
  icon(g, "bell", 420, 54, 20, C.muted);
  icon(g, "search", 360, 54, 20, C.muted);
  g.beginPath(); g.arc(290, 54, 24, 0, Math.PI * 2); g.fillStyle = C.mint; g.fill();
  text(g, "م", 290, 62, { size: 22, weight: "Bold", color: C.brand, align: "center" });

  return { sideX, contentRight: sideX - 48, contentLeft: 48, top: 108 };
}

/** The badge that keeps this honest. */
function reconstructionBadge(g) {
  const label = "بازسازی از رابط کاربری — دادهٔ نمونه (نه اسکرین‌شات)";
  g.save();
  g.font = "20px VazirSemiBold";
  const width = g.measureText(label).width + 44;
  g.restore();
  roundRect(g, W - 300 - width - 24, H - 62, width, 44, 22);
  g.fillStyle = "rgba(182,106,24,0.94)";
  g.fill();
  text(g, label, W - 300 - 40, H - 32, { size: 20, weight: "SemiBold", color: "#ffffff" });
}

function statCard(g, x, y, w, h, { label, value, note, accent = C.brand, tint = C.mint, iconName }) {
  roundRect(g, x, y, w, h, 20);
  g.fillStyle = C.surface;
  g.fill();
  g.strokeStyle = C.line;
  g.lineWidth = 2;
  g.stroke();
  roundRect(g, x + w - 92, y + 28, 60, 60, 16);
  g.fillStyle = tint;
  g.fill();
  icon(g, iconName, x + w - 62, y + 58, 17, accent);
  text(g, label, x + w - 110, y + 62, { size: 21, weight: "Medium", color: C.muted });
  text(g, value, x + w - 30, y + 138, { size: 52, weight: "Black", color: C.ink });
  text(g, note, x + w - 30, y + 176, { size: 19, weight: "Regular", color: C.muted });
}

/* ------------------------------------------------------------------ layout helpers */

/** A white card with an optional heading; returns the drawing area inside its padding. */
function panel(g, x, y, w, h, title, subtitle) {
  roundRect(g, x, y, w, h, 20);
  g.fillStyle = C.surface;
  g.fill();
  g.strokeStyle = C.line;
  g.lineWidth = 2;
  g.stroke();
  let top = y + 34;
  if (title) {
    text(g, title, x + w - 30, top + 22, { size: 24, weight: "Bold" });
    top += 34;
  }
  if (subtitle) {
    text(g, subtitle, x + w - 30, top + 18, { size: 18, weight: "Regular", color: C.muted });
    top += 26;
  }
  return { x: x + 30, y: top + 16, w: w - 60, h: h - (top - y) - 40, right: x + w - 30 };
}

/** A proportion bar: label and value on the right, the track filling the remaining width. */
function barRow(g, y, { right, left, label, percent }) {
  const labelW = measure(g, label, 21, "SemiBold");
  const valueText = `${fa(percent)}٪`;
  const valueW = measure(g, valueText, 21, "Bold");

  text(g, label, right, y, { size: 21, weight: "SemiBold" });
  text(g, valueText, right - labelW - 16, y, { size: 21, weight: "Bold", color: percent > 80 ? C.brand : percent > 65 ? C.amber : C.red });

  const trackRight = right - labelW - valueW - 48;
  const trackW = trackRight - left;
  roundRect(g, left, y - 17, trackW, 16, 8);
  g.fillStyle = C.mint;
  g.fill();
  // Filled from the right, which is where the reading direction starts.
  roundRect(g, trackRight - trackW * (percent / 100), y - 17, trackW * (percent / 100), 16, 8);
  g.fillStyle = percent > 80 ? C.brand : percent > 65 ? C.amber : C.red;
  g.fill();
}

/* ------------------------------------------------------------------ figure 1: dashboard */

function dashboard() {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  const frame = shell(g, { title: "داشبورد", subtitle: "فضای کاری شما", navActive: "داشبورد" });

  const right = frame.contentRight;
  const left = frame.contentLeft;
  const width = right - left;
  const gap = 26;

  text(g, "خوش آمدید، معلم نمونه", right, 176, { size: 34, weight: "Black" });
  text(g, "سه آزمون، دو کلاس در حال تصحیح و چهار برگهٔ نیازمند تصمیم شما.", right, 214, { size: 21, weight: "Regular", color: C.muted });

  /* Four stat cards — values computed from the seeded workspace. */
  const cards = [
    { label: "کل برگه‌های بارگذاری‌شده", value: fa(15), note: "در ۳ آزمون", iconName: "stack", accent: C.blue, tint: C.blueBg },
    { label: "تأییدشده توسط معلم", value: fa(4), note: "نمرهٔ نهایی ثبت شد", iconName: "clipboard", accent: C.brand, tint: C.mint },
    { label: "در انتظار بازبینی", value: fa(4), note: "نیازمند توجه شما", iconName: "clock", accent: C.amber, tint: C.amberBg },
    { label: "میانگین نمرهٔ کلاس", value: "۸۲٫۴٪", note: "بر اساس برگه‌های تصحیح‌شده", iconName: "chart", accent: C.violet, tint: C.violetBg },
  ];
  const cardW = (width - gap * 3) / 4;
  cards.forEach((card, index) => {
    statCard(g, right - cardW * (index + 1) - gap * index, 258, cardW, 196, card);
  });

  /* Left column: the exam that needs attention. Right column: per-question performance. */
  const columnsY = 504;
  const columnsH = 640;
  const leftColumnW = Math.round(width * 0.58);
  const rightColumnW = width - leftColumnW - gap;
  const leftColumnX = right - leftColumnW;
  const rightColumnX = left;

  const attention = panel(g, leftColumnX, columnsY, leftColumnW, columnsH, "آزمون میان‌ترم ریاضی ۱", "دهم ریاضی ۱ · ۱۰ سؤال · ۸ برگه");
  const titleW = measure(g, "آزمون میان‌ترم ریاضی ۱", 24, "Bold");
  badge(g, "نیازمند توجه شما", leftColumnX + leftColumnW - 30 - titleW - 18, columnsY + 26, { size: 18, bg: C.amberBg, fg: C.amber });

  const rows = [
    ["سارا محمدی", "۱۰ / ۱۰", "تأیید نشده", C.brand, C.mint],
    ["امیرحسین کریمی", "۹ / ۱۰", "تأیید نشده", C.brand, C.mint],
    ["نگار رستمی", "۷ / ۱۰", "هویت مبهم", C.amber, C.amberBg],
    ["فاطمه موسوی", "۴ / ۱۰", "دست‌خط ناخوانا", C.red, C.redBg],
    ["کیان شریفی", "—", "در صف تصحیح", C.blue, C.blueBg],
    ["مریم اکبری", "—", "بدون برگه", C.muted, C.surfaceSoft],
  ];
  let rowY = attention.y + 46;
  rows.forEach(([name, score, status, accent, tint], index) => {
    if (index % 2 === 1) {
      g.fillStyle = C.surfaceSoft;
      g.fillRect(attention.x - 14, rowY - 32, attention.w + 28, 62);
    }
    g.beginPath();
    g.arc(attention.right - 34, rowY, 18, 0, Math.PI * 2);
    g.fillStyle = tint;
    g.fill();
    text(g, name.slice(0, 1), attention.right - 34, rowY + 7, { size: 17, weight: "Bold", color: accent, align: "center" });
    text(g, name, attention.right - 66, rowY + 8, { size: 21, weight: "SemiBold" });
    text(g, score, attention.right - 420, rowY + 8, { size: 21, weight: "Bold", color: accent, align: "center" });
    badge(g, status, attention.right - 560, rowY - 17, { size: 17, bg: tint, fg: accent });
    text(g, "مشاهدهٔ برگه", attention.x + 10, rowY + 8, { size: 19, weight: "SemiBold", color: C.brand, align: "left" });
    rowY += 62;
  });
  text(g, "«تأیید نهایی نمره» — نمره‌ها تا تأیید شما موقت هستند", leftColumnX + leftColumnW - 30, columnsY + columnsH - 32, { size: 18, weight: "Medium", color: C.muted });

  const performance = panel(g, rightColumnX, columnsY, rightColumnW, columnsH, "عملکرد کلاس در هر سؤال", "میانگین درصد کسب نمره؛ برای پیدا کردن مفاهیم نیازمند مرور");
  const bars = [
    ["۱ · تستی", 96],
    ["۲ · محاسباتی", 74],
    ["۳ · پاسخ کوتاه", 83],
    ["۴ · تشریحی", 61],
  ];
  let barY = performance.y + 40;
  bars.forEach(([label, percent]) => {
    barRow(g, barY, { right: performance.right, left: performance.x, label, percent });
    barY += 78;
  });

  /* A short, factual note under the bars — what the teacher should do next. */
  roundRect(g, performance.x, barY + 6, performance.w, 150, 16);
  g.fillStyle = C.mint;
  g.fill();
  text(g, "جمع‌بندی قابل اقدام", performance.right - 22, barY + 50, { size: 21, weight: "Bold", color: C.brandDark });
  paragraph(g, "سؤال ۴ پایین‌ترین میانگین را دارد؛ چهار برگه در این سؤال زیر ۵۰٪ گرفته‌اند.", performance.right - 22, barY + 86, performance.w - 44, { size: 19, color: C.brand, lineHeight: 1.7 });

  /* Bottom strip: the two paths a teacher usually takes from here, drawn as buttons. */
  const stripY = columnsY + columnsH + gap;
  roundRect(g, left, stripY, width, 150, 20);
  g.fillStyle = C.surface;
  g.fill();
  g.strokeStyle = C.line;
  g.stroke();
  text(g, "ادامهٔ کار", right - 30, stripY + 48, { size: 22, weight: "Bold" });
  const actions = [
    ["بازبینی ۴ برگهٔ در انتظار", C.brandDark, "#ffffff"],
    ["مشاهدهٔ گزارش کلاس", C.surface, C.ink],
    ["آزمون جدید", C.surface, C.ink],
  ];
  let actionX = right - 30;
  actions.forEach(([label, bg, fg]) => {
    g.font = "22px VazirBold";
    const w = g.measureText(label).width + 56;
    roundRect(g, actionX - w, stripY + 76, w, 58, 14);
    g.fillStyle = bg;
    g.fill();
    if (bg === C.surface) {
      g.strokeStyle = C.lineStrong;
      g.lineWidth = 2;
      g.stroke();
    }
    text(g, label, actionX - w / 2, stripY + 113, { size: 22, weight: "Bold", color: fg, align: "center" });
    actionX -= w + 18;
  });

  /* Classes: the third block of the dashboard, and the reason the page is not empty below the fold. */
  const classesY = stripY + 150 + 44;
  text(g, "کلاس‌های من", right, classesY, { size: 24, weight: "Bold" });
  const classCards = [
    ["دهم ریاضی ۱", "ریاضی ۱ · ۱۴۰۵–۱۴۰۶", 10, 2, "۸۲٪"],
    ["یازدهم تجربی ۲", "زیست‌شناسی ۲ · ۱۴۰۵–۱۴۰۶", 6, 1, "—"],
    ["دوازدهم انسانی ۱", "ادبیات فارسی ۳ · ۱۴۰۵–۱۴۰۶", 5, 0, "—"],
  ];
  const classW = (width - gap * 2) / 3;
  classCards.forEach(([name, meta, students, exams, average], index) => {
    const x = right - classW * (index + 1) - gap * index;
    roundRect(g, x, classesY + 22, classW, 150, 18);
    g.fillStyle = C.surface;
    g.fill();
    g.strokeStyle = C.line;
    g.stroke();
    text(g, name, x + classW - 26, classesY + 66, { size: 24, weight: "Bold" });
    text(g, meta, x + classW - 26, classesY + 96, { size: 18, color: C.muted });
    // Three figures, evenly spaced from the card's left edge, each with its own caption.
    const figures = [
      [`${fa(students)}`, "دانش‌آموز", C.ink],
      [`${fa(exams)}`, "آزمون", C.ink],
      [average, "میانگین", C.brand],
    ];
    figures.forEach(([value, caption, color], figureIndex) => {
      const cellX = x + 26 + figureIndex * 190;
      text(g, value, cellX, classesY + 132, { size: 24, weight: "Black", color, align: "left" });
      text(g, caption, cellX, classesY + 160, { size: 17, weight: "Medium", color: C.muted, align: "left" });
    });
  });

  reconstructionBadge(g);
  return canvas;
}

/* ------------------------------------------------------------------ figure 2: review workspace */

function review() {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  const frame = shell(g, { title: "بازبینی نمرات", subtitle: "آزمون میان‌ترم ریاضی ۱ · دهم ریاضی ۱", navActive: "بازبینی نمرات" });

  const right = frame.contentRight;
  const left = frame.contentLeft;
  const width = right - left;
  const gap = 24;
  const top = 146;
  const height = H - top - 56;

  /* The review screen is three columns: the sheet, the per-question draft, and the decision. */
  const sheetW = Math.round(width * 0.30);
  const decisionW = Math.round(width * 0.28);
  const questionsW = width - sheetW - decisionW - gap * 2;
  const sheetX = right - sheetW;
  const questionsX = sheetX - gap - questionsW;
  const decisionX = left;

  /* — the photographed sheet — */
  roundRect(g, sheetX, top, sheetW, height, 20);
  g.fillStyle = C.surface;
  g.fill();
  g.strokeStyle = C.line;
  g.stroke();
  text(g, "برگهٔ اصلی", sheetX + sheetW - 26, top + 44, { size: 23, weight: "Bold" });
  text(g, "صفحهٔ ۱ از ۲", sheetX + 30, top + 46, { size: 18, weight: "SemiBold", color: C.blue, align: "left" });

  const paperX = sheetX + 26;
  const paperW = sheetW - 52;
  const paperY = top + 76;
  const paperH = height - 116;
  roundRect(g, paperX, paperY, paperW, paperH, 10);
  g.fillStyle = "#fdfcf7";
  g.fill();
  g.strokeStyle = C.lineStrong;
  g.stroke();
  g.strokeStyle = "rgba(65,115,159,0.15)";
  g.lineWidth = 1.5;
  for (let line = paperY + 120; line < paperY + paperH - 30; line += 52) {
    g.beginPath(); g.moveTo(paperX + 20, line); g.lineTo(paperX + paperW - 20, line); g.stroke();
  }
  text(g, "نام: نگار رستمی", paperX + paperW - 34, paperY + 52, { size: 22, weight: "SemiBold", color: "#2b3b38" });
  text(g, "کلاس: دهم ریاضی ۱", paperX + paperW - 34, paperY + 84, { size: 19, weight: "Regular", color: "#5c6f6a" });
  const handwriting = ["۱)  f(5) = 7", "٢)  3x + 7 = 22", "     3x = 15", "     x = 5", "۳)  x − 4 ≥ 0", "     x ≥ 4", "۴)  تابع یک‌به‌یک…"];
  let inkY = paperY + 150;
  handwriting.forEach((line) => {
    text(g, line, paperX + paperW - 44, inkY, { size: 22, weight: "Regular", color: "#274b57" });
    inkY += 52;
  });
  g.strokeStyle = "rgba(188,81,79,0.7)";
  g.lineWidth = 3;
  g.setLineDash([9, 7]);
  roundRect(g, paperX + 50, paperY + 150 + 52 * 6 - 34, paperW - 100, 52, 8);
  g.stroke();
  g.setLineDash([]);
  badge(g, "سؤال ۴ · دست‌خط ناخوانا", paperX + paperW - 20, paperY + paperH - 52, { size: 16, bg: C.redBg, fg: C.red });

  /* — per-question draft — */
  const draft = panel(g, questionsX, top, questionsW, height, "پیش‌نویس تصحیح", "قابل ویرایش · مقدار اولیه حفظ می‌شود");
  const questionRows = [
    { n: 1, type: "تستی", score: 2, max: 2, conf: 0.97, note: "گزینهٔ ۷ انتخاب شده است.", flag: null },
    { n: 2, type: "محاسباتی", score: 2, max: 3, conf: 0.68, note: "مراحل انتقال و تقسیم درست؛ پاسخ پایانی مبهم است.", flag: "اعتماد پایین" },
    { n: 3, type: "پاسخ کوتاه", score: 2, max: 2, conf: 0.94, note: "دامنه درست نوشته شده است.", flag: null },
    { n: 4, type: "تشریحی", score: 2, max: 3, conf: 0.81, note: "تعریف‌ها آمده، مثال کوتاه است.", flag: null },
  ];
  let qY = draft.y;
  const qH = 176;
  questionRows.forEach((row) => {
    roundRect(g, draft.x - 14, qY, draft.w + 28, qH, 14);
    g.fillStyle = C.surfaceSoft;
    g.fill();
    g.strokeStyle = row.flag ? "rgba(182,106,24,0.55)" : C.line;
    g.lineWidth = row.flag ? 2.5 : 1.5;
    g.stroke();

    text(g, `سؤال ${fa(row.n)} · ${row.type}`, draft.right - 14, qY + 40, { size: 22, weight: "Bold" });
    roundRect(g, draft.x, qY + 18, 132, 44, 10);
    g.fillStyle = C.surface;
    g.fill();
    g.strokeStyle = C.lineStrong;
    g.lineWidth = 1.5;
    g.stroke();
    text(g, `${fa(row.score)} از ${fa(row.max)}`, draft.x + 66, qY + 48, { size: 21, weight: "Bold", align: "center" });

    const confW = 250;
    roundRect(g, draft.x, qY + 92, confW, 14, 7);
    g.fillStyle = C.mint;
    g.fill();
    roundRect(g, draft.x + confW * (1 - row.conf), qY + 92, confW * row.conf, 14, 7);
    g.fillStyle = row.conf > 0.85 ? C.brand : C.amber;
    g.fill();
    text(g, `اعتماد ${fa(Math.round(row.conf * 100))}٪`, draft.x, qY + 138, { size: 18, weight: "Medium", color: C.muted, align: "left" });

    paragraph(g, row.note, draft.right - 14, qY + 118, draft.w - 300, { size: 19, color: C.muted, lineHeight: 1.6 });
    if (row.flag) badge(g, row.flag, draft.right - 14, qY + 138, { size: 16, bg: C.amberBg, fg: C.amber });
    qY += qH + 18;
  });

  /* — identity and decision — */
  const decision = panel(g, decisionX, top, decisionW, height, "انتساب هویت نیازمند تأیید است", "نام روی برگه با دو دانش‌آموز کلاس هم‌خوانی دارد.");
  const candidates = [
    ["نگار رستمی", "۴۰۱۱۲۰۳", true],
    ["نگار رستمی‌نژاد", "۴۰۱۱۲۱۱", false],
  ];
  let candY = decision.y + 10;
  candidates.forEach(([name, code, selected]) => {
    roundRect(g, decision.x - 14, candY, decision.w + 28, 76, 12);
    g.fillStyle = selected ? C.mint : C.surfaceSoft;
    g.fill();
    g.strokeStyle = selected ? C.brand : C.line;
    g.lineWidth = selected ? 2.5 : 1.5;
    g.stroke();
    g.beginPath();
    g.arc(decision.x + 20, candY + 38, 11, 0, Math.PI * 2);
    g.strokeStyle = selected ? C.brand : C.lineStrong;
    g.stroke();
    if (selected) {
      g.beginPath();
      g.arc(decision.x + 20, candY + 38, 5.5, 0, Math.PI * 2);
      g.fillStyle = C.brand;
      g.fill();
    }
    text(g, name, decision.right - 14, candY + 34, { size: 22, weight: "SemiBold" });
    text(g, `کد دانش‌آموزی ${code}`, decision.right - 14, candY + 62, { size: 18, color: C.muted });
    candY += 90;
  });

  roundRect(g, decision.x - 14, candY + 12, decision.w + 28, 132, 14);
  g.fillStyle = C.mint;
  g.fill();
  text(g, "جمع نمرهٔ پیش‌نویس", decision.right - 14, candY + 56, { size: 21, weight: "Medium", color: C.brand });
  text(g, "۸ از ۱۰", decision.right - 14, candY + 116, { size: 44, weight: "Black", color: C.brandDark });
  text(g, "۸۰٪ · حد قبولی ۱۰", decision.x, candY + 112, { size: 19, weight: "Medium", color: C.muted, align: "left" });

  const buttons = [
    ["تأیید هویت و انتساب", C.brand, "#ffffff"],
    ["تأیید نهایی نمره", C.brandDark, "#ffffff"],
    ["ثبت بازخورد معلم", C.surface, C.ink],
  ];
  let buttonY = candY + 176;
  buttons.forEach(([label, bg, fg]) => {
    roundRect(g, decision.x - 14, buttonY, decision.w + 28, 62, 12);
    g.fillStyle = bg;
    g.fill();
    if (bg === C.surface) {
      g.strokeStyle = C.lineStrong;
      g.lineWidth = 2;
      g.stroke();
    }
    text(g, label, decision.x + decision.w / 2, buttonY + 41, { size: 22, weight: "Bold", color: fg, align: "center" });
    buttonY += 76;
  });

  /* Audit trail: what the screen records about this sheet, entry by entry. */
  g.strokeStyle = C.line;
  g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(decision.x - 14, buttonY + 6); g.lineTo(decision.right + 14, buttonY + 6); g.stroke();
  text(g, "سابقهٔ برگه", decision.right - 14, buttonY + 46, { size: 20, weight: "Bold" });

  const trail = [
    ["تصحیح پیش‌نویس", "۶ آذر ۱۱:۰۰ · سامانه", C.brand, C.mint],
    ["اعلام ابهام در هویت", "۶ آذر ۱۱:۰۰ · سامانه", C.amber, C.amberBg],
    ["بازبینی معلم — در انتظار", "امروز · معلم", C.muted, C.surfaceSoft],
  ];
  let trailY = buttonY + 84;
  trail.forEach(([action, meta, accent, tint]) => {
    g.beginPath();
    g.arc(decision.right - 22, trailY + 6, 7, 0, Math.PI * 2);
    g.fillStyle = accent;
    g.fill();
    text(g, action, decision.right - 42, trailY + 13, { size: 19, weight: "SemiBold" });
    text(g, meta, decision.right - 42, trailY + 40, { size: 17, color: C.muted });
    trailY += 66;
  });
  text(g, "هر اصلاح دستی با مقدار اولیهٔ خود ثبت می‌شود.", decision.right - 14, trailY + 22, { size: 17, color: C.muted });
  text(g, "نمره‌ها تا تأیید شما موقت هستند", decision.right - 14, top + height - 26, { size: 18, weight: "Medium", color: C.muted });

  reconstructionBadge(g);
  return canvas;
}

/* ------------------------------------------------------------------ figure 3: reports */

function reports() {
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  const frame = shell(g, { title: "گزارش و تحلیل", subtitle: "آزمون میان‌ترم ریاضی ۱ · دهم ریاضی ۱", navActive: "گزارش و تحلیل" });

  const right = frame.contentRight;
  const left = frame.contentLeft;
  const width = right - left;
  const gap = 24;

  text(g, "گزارش آزمون و عملکرد کلاس", right, 176, { size: 34, weight: "Black" });

  const summary = [
    ["میانگین کلاس", "۸۲٫۴٪"],
    ["نرخ قبولی", "۷۱٪"],
    ["برگهٔ تأییدشده", "۴ از ۷"],
    ["نیازمند بازبینی", "۲"],
  ];
  const sw = (width - gap * 3) / 4;
  summary.forEach(([label, value], index) => {
    const x = right - sw * (index + 1) - gap * index;
    roundRect(g, x, 216, sw, 128, 18);
    g.fillStyle = C.surface;
    g.fill();
    g.strokeStyle = C.line;
    g.stroke();
    text(g, label, x + sw - 26, 258, { size: 20, weight: "Medium", color: C.muted });
    text(g, value, x + sw - 26, 312, { size: 40, weight: "Black" });
  });

  /* Two equal panels: the distribution, and the per-question analysis. */
  const panelsY = 384;
  const panelsH = 470;
  const halfW = Math.floor((width - gap) / 2);
  const rightPanelX = right - halfW;
  const leftPanelX = left;

  const hist = panel(g, rightPanelX, panelsY, halfW, panelsH, "توزیع نمره‌های کلاس", "آمار فقط از برگه‌های دارای نتیجه محاسبه شده است.");
  const buckets = [["۰–۴۹", 1], ["۵۰–۵۹", 1], ["۶۰–۶۹", 1], ["۷۰–۷۹", 1], ["۸۰–۸۹", 2], ["۹۰–۱۰۰", 1]];
  const maxCount = Math.max(...buckets.map(([, count]) => count));
  const slotW = (hist.w - 20) / buckets.length;
  const barW = slotW - 34;
  const baseY = hist.y + hist.h - 60;
  const topValue = 220;
  buckets.forEach(([label, count], index) => {
    const x = hist.right - 10 - slotW * (index + 1) + 17;
    const barH = (count / maxCount) * topValue;
    roundRect(g, x, baseY - barH, barW, barH, 8);
    g.fillStyle = index >= 4 ? C.brand : index >= 2 ? C.mintStrong : C.amberBg;
    g.fill();
    text(g, fa(count), x + barW / 2, baseY - barH - 12, { size: 19, weight: "Bold", align: "center" });
    // A range such as ۹۰–۱۰۰ must be drawn left-to-right, or the dash splits it backwards.
    text(g, label, x + barW / 2, baseY + 30, { size: 17, weight: "Medium", color: C.muted, align: "center", dir: "ltr" });
  });
  g.strokeStyle = C.lineStrong;
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(hist.x, baseY); g.lineTo(hist.right, baseY); g.stroke();

  const analysis = panel(g, leftPanelX, panelsY, halfW, panelsH, "تحلیل سؤال‌به‌سؤال", "میانگین درصد کسب نمره در هر سؤال");
  const perQuestion = [
    ["۱ · تستی", 96, "بدون پاسخ پرچم‌دار"],
    ["۲ · محاسباتی", 74, "خطای انتقالی در ۲ برگه"],
    ["۳ · پاسخ کوتاه", 83, "دامنه در ۱ برگه نادرست"],
    ["۴ · تشریحی", 61, "نیازمند مرور مفهوم"],
  ];
  let pqY = analysis.y + 34;
  perQuestion.forEach(([label, percent, note]) => {
    text(g, label, analysis.right, pqY, { size: 21, weight: "SemiBold" });
    const trackW = analysis.w - 210;
    const trackX = analysis.right - 150 - trackW;
    roundRect(g, trackX, pqY - 16, trackW, 16, 8);
    g.fillStyle = C.mint;
    g.fill();
    roundRect(g, trackX + trackW * (1 - percent / 100), pqY - 16, trackW * (percent / 100), 16, 8);
    g.fillStyle = percent > 80 ? C.brand : percent > 65 ? C.amber : C.red;
    g.fill();
    text(g, `${fa(percent)}٪`, analysis.x + 64, pqY, { size: 20, weight: "Bold", color: C.muted, align: "left" });
    text(g, note, analysis.right - 214, pqY + 34, { size: 17, color: C.muted });
    pqY += 96;
  });

  /* Roster table across the full width. */
  const tableY = panelsY + panelsH + gap;
  const tableH = 330;
  roundRect(g, left, tableY, width, tableH, 20);
  g.fillStyle = C.surface;
  g.fill();
  g.strokeStyle = C.line;
  g.stroke();
  text(g, "کارنامهٔ دانش‌آموزان", right - 28, tableY + 48, { size: 24, weight: "Bold" });
  badge(g, "خروجی CSV", left + 200, tableY + 24, { size: 17, bg: C.mint, fg: C.brand });
  badge(g, "چاپ کارنامه", left + 330, tableY + 24, { size: 17, bg: C.surfaceSoft, fg: C.ink });

  const colX = [right - 28, right - 420, right - 580, right - 740, right - 900, right - 1060, right - 1260];
  ["دانش‌آموز", "سؤال ۱", "سؤال ۲", "سؤال ۳", "سؤال ۴", "جمع", "وضعیت"].forEach((label, index) => {
    text(g, label, colX[index], tableY + 104, { size: 18, weight: "Bold", color: C.muted, align: index === 0 || index === 6 ? "right" : "center" });
  });

  const roster = [
    ["سارا محمدی", "۲", "۳", "۲", "۳", "۱۰", "تأییدشده", C.brand, C.mint],
    ["امیرحسین کریمی", "۲", "۳", "۲", "۲", "۹", "تأییدشده", C.brand, C.mint],
    ["نگار رستمی", "۲", "۲", "۱", "۲", "۷", "نیازمند بازبینی", C.amber, C.amberBg],
    ["فاطمه موسوی", "۱", "۱", "۱", "۱", "۴", "دست‌خط ناخوانا", C.red, C.redBg],
  ];
  let rowY = tableY + 146;
  roster.forEach(([name, q1, q2, q3, q4, total, status, accent, tint], index) => {
    if (index % 2 === 1) {
      g.fillStyle = C.surfaceSoft;
      g.fillRect(left + 14, rowY - 26, width - 28, 52);
    }
    text(g, name, colX[0], rowY, { size: 21, weight: "SemiBold" });
    [q1, q2, q3, q4].forEach((cell, cellIndex) => {
      text(g, cell, colX[cellIndex + 1], rowY, { size: 21, color: C.muted, align: "center" });
    });
    text(g, total, colX[5], rowY, { size: 22, weight: "Black", align: "center" });
    badge(g, status, colX[6] + 190, rowY - 19, { size: 16, bg: tint, fg: accent });
    rowY += 52;
  });

  reconstructionBadge(g);
  return canvas;
}

/* ------------------------------------------------------------------ output */

const figures = [
  ["09-ui-dashboard", dashboard(), "داشبورد معلم با دادهٔ نمونه: آمار آزمون‌ها، صف بازبینی و عملکرد کلاس."],
  ["10-ui-review", review(), "صفحهٔ بازبینی: برگه، پیش‌نویس هر سؤال و تصمیم معلم در یک قاب."],
  ["11-ui-reports", reports(), "گزارش آزمون: توزیع نمره، تحلیل سؤال‌به‌سؤال و کارنامهٔ کلاس."],
];

for (const [name, canvas] of figures) {
  const file = path.join(HERE, `${name}.png`);
  fs.writeFileSync(file, canvas.toBuffer("image/png"));
  console.log(`${name}.png  ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
}

const captions = {
  note: "این تصاویر بازسازی رابط کاربری با دادهٔ نمونه هستند، نه اسکرین‌شات. برچسب «بازسازی» روی هر تصویر همین را می‌گوید.",
  items: figures.map(([, , caption], index) => `${index + 9} · ${caption}`),
};
fs.writeFileSync(path.join(HERE, "ui-figures.json"), JSON.stringify(captions, null, 2));
console.log("ui-figures.json");
