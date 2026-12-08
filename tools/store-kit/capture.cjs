/**
 * Records a store-listing screenshot run from a real browser session.
 *
 * The point of this file: the person who owns the site sits at a browser that can reach it. This
 * script borrows that browser and writes down everything needed to rebuild the store shots later —
 * a capture of each page, the exact page it came from, the size it was taken at, and a suggested
 * Persian title. Nobody has to crop, resize or name anything by hand, and nothing is uploaded: the
 * browser writes to a folder next to the user's Downloads.
 *
 * Log in yourself, then press Enter in the terminal. The script never sees a password.
 *
 *   npm i --no-save playwright            # once, on your own computer
 *   node tools/store-kit/capture.cjs --out ~/Downloads/tasko-run
 *
 * Options
 *   --out <dir>        where the run folder is written (default ./store-run)
 *   --url <base>       first page to open (default https://tasko.arounidea.com)
 *   --width <px>       viewport width  (default 412  — a common Android width)
 *   --height <px>      viewport height (default 915)
 *   --scale <n>        devicePixelRatio  (default 2 → 824×1830 source for a 1080×1920 slot)
 *   --shots <n>        how many screenshots to take (default 8)
 *   --headless         run without a window (you cannot log in, so only use it on public pages)
 *
 * The output folder is exactly what `node tools/store-kit/build.cjs --run <dir>` expects.
 */
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};
const has = (name) => argv.includes(`--${name}`);

const OUT = path.resolve(flag("out", "store-run"));
const BASE = flag("url", "https://tasko.arounidea.com");
const PROFILE_PATH = flag("profile", "");
const PROFILE = PROFILE_PATH ? JSON.parse(fs.readFileSync(path.resolve(PROFILE_PATH), "utf8")) : {};
const HOME = PROFILE.home || "https://tasko.arounidea.com";
const VIEWPORT = {
  width: Number(flag("width", 412)),
  height: Number(flag("height", 915)),
};
const SCALE = Number(flag("scale", 2));
const MAX_SHOTS = Number(flag("shots", 8));

/* Suggested titles, in the order the store usually wants them: what the app is for, then the one
 * thing each screen does best. They are suggestions — `run.json` is a plain file and can be edited
 * before building. A screen that is not in this list still gets a title, derived from its address. */
const FALLBACK_TITLES = [
  ["ورود و شروع کار", "همان لحظهٔ اول: ورود معلم و مدیر به فضای کاری."],
  ["داشبورد", "کارهای امروز، آزمون‌های در جریان و میان‌برهای هر روز."],
  ["فهرست آزمون‌ها", "همهٔ آزمون‌ها با وضعیت تصحیح و نمرهٔ کلاس."],
  ["ساخت آزمون", "تعریف آزمون، بارم و کلید پاسخ در یک مسیر."],
  ["بارگذاری برگه‌ها", "عکس یا اسکن برگه‌ها، دسته‌ای و بدون تغییر نام."],
  ["راهنمای تصحیح", "معیارهای نمره‌دهی، پیش از دیدن اولین برگه."],
  ["تصحیح و بازبینی", "نمرهٔ پیشنهادی کنار پاسخ دانش‌آموز، برای تأیید معلم."],
  ["کارنامه", "نتیجهٔ نهایی، آمادهٔ چاپ و تحویل به خانواده."],
  ["کلاس‌ها و دانش‌آموزان", "فهرست کلاس، حضور و غیاب و سابقهٔ هر دانش‌آموز."],
  ["گزارش‌ها", "عددهای کلاس: میانگین، توزیع نمره و سؤال‌های سخت."],
  ["تنظیمات", "سیاست تصحیح، آستانهٔ ارجاع و تأیید الزامی معلم."],
  ["مدیریت سامانه", "حساب‌ها، مصرف سرویس و انتخاب سرویس مدل."],
];

const TITLES = PROFILE.titles || FALLBACK_TITLES;

function label(url, index) {
  const [title, body] = TITLES[index] || [`صفحهٔ ${index + 1}`, ""];
  let route = "/";
  try {
    route = new URL(url).pathname;
  } catch {}
  return { title, body, route };
}

/* Reads one line. Empty (just Enter) means "next shot", `q` means "that is enough". */
function waitForEnter(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
}

(async () => {
  let playwright;
  try {
    playwright = require("playwright");
  } catch {
    console.error("playwright is not installed here. Run:  npm i --no-save playwright");
    process.exit(1);
  }

  fs.mkdirSync(path.join(OUT, "raw"), { recursive: true });

  /* A normal, visible browser with a persistent profile: the cookies and the storage the site set
   * during your own login are what the captures use. */
  const context = await playwright.chromium.launchPersistentContext(path.join(OUT, ".profile"), {
    headless: has("headless"),
    viewport: VIEWPORT,
    deviceScaleFactor: SCALE,
    locale: "fa-IR",
    timezoneId: "Asia/Tehran",
    colorScheme: "light",
    args: ["--force-device-scale-factor=" + SCALE],
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(HOME, { waitUntil: "domcontentloaded" }).catch(() => {});

  console.log("\nThe browser is open on " + HOME);
  console.log("Log in, open the screen you want first, then come back here.");
  console.log("Every Enter press takes one screenshot.\n");
  await waitForEnter("Press Enter for screenshot 1 …");

  const shots = [];
  let index = 0;

  while (index < MAX_SHOTS) {
    /* Fonts and the last layout shift decide whether a capture looks finished. Wait for the first,
     * give the second a moment, then take the frame. */
    await page.evaluate(() => document.fonts.ready).catch(() => {});
    await page.waitForTimeout(600);

    const name = String(index).padStart(2, "0") + "-shot";
    const file = path.join(OUT, "raw", `${name}.png`);
    await page.screenshot({ path: file });

    const meta = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    const text = label(meta.url, index);
    shots.push({ file: `raw/${name}.png`, url: meta.url, ...text, viewport: { width: meta.width, height: meta.height }, scale: SCALE });

    const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    console.log(`  ${name}.png  ${size.w}×${size.h} css  →  ${size.w * SCALE}×${size.h * SCALE} px  ${meta.url}`);

    index += 1;
    if (index >= MAX_SHOTS) break;

    const answer = await waitForEnter(`Press Enter for screenshot ${index + 1}, or type q + Enter to finish … `);
    if (answer.toLowerCase().startsWith("q")) break;
  }

  fs.writeFileSync(
    path.join(OUT, "run.json"),
    JSON.stringify({ app: new URL(HOME).host, capturedAt: new Date().toISOString(), viewport: VIEWPORT, scale: SCALE, shots }, null, 2),
  );

  console.log(`\nDone. ${shots.length} capture(s) + run.json in ${OUT}`);
  console.log(`Build the store images with:  node tools/store-kit/build.cjs --run ${OUT}`);
  await context.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
