/**
 * Produces the phone-sized captures that `build.cjs` converts into store images.
 *
 * On a computer that can open the site, use `capture.cjs` instead — it drives a real browser where
 * the person logs in by hand and presses Enter per screen. This one is the unattended variant, for a
 * machine that already has a session and a screenshot of the product on it: it walks a fixed list of
 * routes with a phone viewport and a phone pixel ratio, so the output is already 1080-wide source
 * material rather than a desktop capture squeezed down.
 *
 *   BASE=http://127.0.0.1:3000 SHOT_USER=teacher SHOT_PASSWORD=… node tools/store-kit/capture-phone.cjs --out ./store-run
 *
 * A route that does not exist is skipped with a line in the log, not a failure: a real app does not
 * always have all of these screens.
 */
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./chromium.cjs");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const BASE = process.env.BASE || flag("url", "http://127.0.0.1:3000");
const OUT = path.resolve(flag("out", "store-run"));
const USER = process.env.SHOT_USER || "teacher";
const PASSWORD = process.env.SHOT_PASSWORD || "";
const VIEWPORT = { width: 412, height: 915 };
const SCALE = 2;

const ROUTES = [
  { route: "/login", name: "login", public: true, title: "ورود و شروع کار", body: "همان لحظهٔ اول: ورود معلم و مدیر به فضای کاری." },
  { route: "/", name: "dashboard", title: "داشبورد", body: "کارهای امروز، آزمون‌های در جریان و میان‌برهای هر روز." },
  { route: "/exams", name: "exams", title: "فهرست آزمون‌ها", body: "همهٔ آزمون‌ها با وضعیت تصحیح، در یک نگاه." },
  { route: "/classes", name: "classes", title: "کلاس‌ها و دانش‌آموزان", body: "فهرست کلاس و سابقهٔ هر دانش‌آموز." },
  { route: "/reports", name: "reports", title: "گزارش‌ها", body: "عددهای کلاس: میانگین، توزیع نمره و سؤال‌های سخت." },
  { route: "/settings", name: "settings", title: "تنظیمات", body: "سیاست تصحیح، آستانهٔ ارجاع و تأیید الزامی معلم." },
];

(async () => {
  fs.mkdirSync(path.join(OUT, "raw"), { recursive: true });
  const { instance, label } = await launch();
  console.log(`browser: ${label}`);

  const context = await instance.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: SCALE,
    locale: "fa-IR",
    timezoneId: "Asia/Tehran",
    colorScheme: "light",
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();

  if (PASSWORD) {
    await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
    await page.fill('input[name="username"], input#username, input[type="text"]', USER);
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button.login-submit, button[type="submit"]');
    await page.waitForLoadState("networkidle").catch(() => {});
  }

  const shots = [];
  for (const item of ROUTES) {
    if (!item.public && !PASSWORD) continue;
    const response = await page.goto(`${BASE}${item.route}`, { waitUntil: "networkidle", timeout: 60000 }).catch(() => null);
    if (!response || response.status() >= 400) {
      console.log(`- ${item.route} skipped (${response ? response.status() : "no response"})`);
      continue;
    }
    await page.evaluate(() => document.fonts.ready).catch(() => {});
    await page.waitForTimeout(800);

    const file = path.join(OUT, "raw", `${String(shots.length).padStart(2, "0")}-${item.name}.png`);
    await page.screenshot({ path: file });
    shots.push({ file: `raw/${path.basename(file)}`, url: page.url(), route: item.route, title: item.title, body: item.body, viewport: VIEWPORT, scale: SCALE });
    console.log(`  ${path.basename(file)}  ${VIEWPORT.width * SCALE}×${VIEWPORT.height * SCALE}px  ${item.route}`);
  }

  fs.writeFileSync(
    path.join(OUT, "run.json"),
    JSON.stringify({ app: new URL(BASE).host, capturedAt: new Date().toISOString(), viewport: VIEWPORT, scale: SCALE, shots }, null, 2),
  );
  console.log(`\n${shots.length} capture(s) + run.json in ${OUT}`);
  await context.close();
  await instance.close();
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
