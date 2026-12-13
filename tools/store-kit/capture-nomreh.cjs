/**
 * Captures the product itself, for the store listings.
 *
 * Every image produced from this run is a photograph of the running application: headless Chromium
 * against a real Nomreh instance, logged in as the sample teacher, with sample data written through
 * the app's own storage layer. Nothing is drawn, mocked up or "approximated" — the point of a store
 * screenshot is that the buyer sees what they will get.
 *
 *   BASE=http://127.0.0.1:3000 SHOT_USER=teacher SHOT_PASSWORD=123456789 \
 *     node tools/store-kit/capture-nomreh.cjs --out /tmp/nomreh-store-run
 *
 * Output (one folder, written to `--out`):
 *   raw/*.png     phone-width captures, 824×1830 px (412 css at 2×)
 *   run.json      one entry per capture: route, title, description, and where it came from
 *
 * Differences from `capture-runner.cjs`, which stays generic:
 *
 *   - every shot is one of the product's real teacher screens, in the order a teacher meets them,
 *     and the description says what the screen does rather than what it looks like;
 *   - a screen that did not render is a failure, not a skip: a store listing with a blank frame in
 *     the middle is worse than a listing with one screenshot fewer;
 *   - the scroll position per screen is fixed, because a phone frame shows one screenful and the
 *     interesting part of a long page is rarely the top;
 *   - it records the build it photographed (`/api/diagnostics` where available) so the listing can
 *     say which version it shows.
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
const PASSWORD = process.env.SHOT_PASSWORD || "123456789";
const ONLY = flag("only", ""); // comma-separated names, for re-shooting one screen

const VIEWPORT = { width: 412, height: 915 };
const SCALE = 2;

/**
 * The frames. `title` and `body` are what the store image carries; `scroll` is where the page is
 * positioned, in css pixels; `wait` is what must exist before the shutter.
 *
 * The order is the order of the teacher's work, not the order of the menu: an exam is created, the
 * sheets come in, the model proposes, the teacher confirms, the numbers come out. A listing that
 * follows that order answers "what would I do with this?" before "what else does it have?".
 */
const SHOTS = [
  {
    name: "01-dashboard",
    route: "/",
    title: "کل کار معلم، در یک صفحه",
    body: "برگه‌های رسیده، تأییدشده و منتظر بازبینی، با میانگین واقعی کلاس — همه از تصحیح‌های خودتان.",
    scroll: 0,
  },
  {
    name: "02-new-exam",
    route: "/grading",
    title: "ساخت آزمون در چهار گام",
    body: "مشخصات، بارم هر سؤال، برگه‌ها و اجرا؛ پیش‌نویس خودکار ذخیره می‌شود.",
    scroll: 0,
  },
  {
    name: "03-exam-questions",
    route: "/grading?exam=exam-mid-10a&step=2",
    title: "بارم و کلید پاسخ، سؤال به سؤال",
    body: "هر سؤال بارم و پاسخ درست خودش را دارد و جمع بارم پیش از دیدن برگه‌ها بسته می‌شود.",
    scroll: 0,
  },
  {
    name: "04-upload",
    route: "/grading?exam=exam-mid-10a&step=3",
    title: "برگه‌ها با عکس یا PDF",
    body: "عکس گوشی یا اسکن؛ هر برگه به دانش‌آموز خودش نسبت داده می‌شود، دسته‌ای و بدون تغییر نام.",
    scroll: 330,
  },
  {
    name: "05-run",
    route: "/grading?exam=exam-mid-10a&step=4",
    title: "تصحیح، سؤال به سؤال",
    body: "هر سؤال با بارم و معیار خودش بررسی می‌شود؛ هر موردی که مطمئن نباشد برای معلم کنار می‌رود.",
    scroll: 330,
  },
  {
    name: "06-review-list",
    route: "/review?exam=exam-mid-10a",
    title: "نمرهٔ پیشنهادی، کنار نام هر دانش‌آموز",
    body: "وضعیت هر برگه روشن است: تصحیح‌شده، تأییدشده یا نیازمند بازبینی. نمره تا تأیید شما نهایی نیست.",
    scroll: 0,
  },
  {
    name: "07-review-question",
    route: "/review?exam=exam-mid-10a&submission=sub-4011206",
    title: "نمرهٔ هر سؤال، با دلیل و درجهٔ اطمینان",
    body: "نمرهٔ پیشنهادی، اعتماد مدل به آن، پاسخ دانش‌آموز و پیوند به همان بخش برگهٔ اصلی.",
    scroll: 1400,
  },
  {
    name: "08-exam-detail",
    route: "/exams/exam-mid-10a",
    title: "وضعیت هر آزمون",
    body: "چند برگه رسیده، چند برگه تأیید شده و چند برگه منتظر شماست — برای هر آزمون جدا.",
    scroll: 0,
  },
  {
    name: "09-reports",
    route: "/reports",
    title: "گزارش کلاس",
    body: "میانگین، توزیع نمره و سؤال‌هایی که بیشترین اشتباه را داشته‌اند؛ ساخته‌شده از همان تصحیح‌ها.",
    scroll: 0,
  },
  {
    name: "10-classes",
    route: "/classes",
    title: "کلاس‌ها و دانش‌آموزان",
    body: "فهرست کلاس و سابقهٔ هر دانش‌آموز؛ نمره به نام او ثبت می‌شود، نه به شمارهٔ برگه.",
    scroll: 0,
  },
  {
    name: "11-knowledge",
    route: "/knowledge",
    title: "راهنمای روش و پایگاه دانش",
    body: "راهنمای تصحیح مدرسه و نمونه‌های تأییدشده، تا معیار نمره‌دهی برای همهٔ معلم‌ها یکی باشد.",
    scroll: 0,
  },
  {
    name: "12-settings",
    route: "/settings",
    title: "سیاست تصحیح، زیر نظر معلم",
    body: "آستانهٔ ارجاع، دقت در برابر سرعت و تأیید الزامی معلم؛ هر گزینه اثرش را توضیح می‌دهد.",
    scroll: 0,
  },
];

/**
 * Reads the capture back and refuses it if it is a single flat colour, or if almost all of it is one
 * colour. Persian UI on a near-white background is mostly white by design, so the test is not "is it
 * bright" but "does it have structure": a real screen has hundreds of distinct colours, a failed one
 * has a handful.
 */
async function assertNotBlank(file, name) {
  const { loadImage, createCanvas } = require("@napi-rs/canvas");
  const image = await loadImage(file);
  const canvas = createCanvas(120, 260);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0, 120, 260);
  const { data } = context.getImageData(0, 0, 120, 260);
  const colours = new Set();
  for (let index = 0; index < data.length; index += 4) {
    colours.add((data[index] >> 3) << 10 | (data[index + 1] >> 3) << 5 | (data[index + 2] >> 3));
  }
  if (colours.size < 24) {
    throw new Error(`${name}: the capture has only ${colours.size} distinct colours — the screen did not render`);
  }
}

async function main() {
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

  const problems = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message.split("\n")[0].slice(0, 160)}`));

  /* Sign in once. The login button carries no type attribute, so it is targeted by its class — the
   * same trap the presentation runbook records. */
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle", timeout: 120000 });
  await page.fill('input[name="username"]', USER);
  await page.fill('input[name="password"]', PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60000 }),
    page.click("button.login-submit"),
  ]);
  console.log(`signed in as ${USER}`);

  const wanted = ONLY ? new Set(ONLY.split(",").map((name) => name.trim())) : null;
  const shots = [];

  for (const shot of SHOTS) {
    if (wanted && !wanted.has(shot.name)) continue;
    const url = `${BASE}${shot.route}`;
    const response = await page.goto(url, { waitUntil: "networkidle", timeout: 120000 });
    if (response && response.status() >= 400) throw new Error(`${shot.name}: ${shot.route} answered ${response.status()}`);
    await page.evaluate(() => document.fonts.ready);
    /* The workspace shell scrolls its own content pane, so both are set: a page that scrolls the
     * window and one that scrolls `.page-content` end up in the same place. */
    await page.evaluate((top) => {
      document.querySelector(".page-content")?.scrollTo({ top });
      window.scrollTo({ top });
    }, shot.scroll);
    await page.waitForTimeout(900);
    const file = path.join(OUT, "raw", `${shot.name}.png`);
    await page.screenshot({ path: file });

    /* A blank frame is the one failure a screenshot run must not pass on: a white picture in a
     * listing looks like the app is broken. The check reads the pixels back out of the PNG that was
     * just written rather than asking the page how it feels — a page that failed to hydrate will
     * happily report that it is fine. */
    await assertNotBlank(file, shot.name);

    const bytes = fs.statSync(file).size;
    if (bytes < 9000) throw new Error(`${shot.name}: the capture is only ${bytes} bytes — the screen did not render`);

    shots.push({
      file: `raw/${shot.name}.png`,
      url,
      route: shot.route,
      title: shot.title,
      body: shot.body,
      bytes,
    });
    console.log(`${shot.name}.png  ${Math.round(bytes / 1024)} KB  ${shot.route}`);
  }

  /* Which build was photographed. A listing should be able to say what version it shows, and the
   * person rebuilding these later needs to know whether the pictures are older than the code. */
  let build = null;
  try {
    const response = await page.request.get(`${BASE}/api/diagnostics`);
    if (response.ok()) {
      const body = await response.json();
      build = body?.build?.id || body?.buildId || body?.version || null;
    }
  } catch {
    /* diagnostics is optional; its absence must not fail a screenshot run */
  }

  fs.writeFileSync(
    path.join(OUT, "run.json"),
    JSON.stringify(
      {
        app: BASE,
        capturedAt: new Date().toISOString(),
        viewport: VIEWPORT,
        scale: SCALE,
        build,
        shots,
        problems,
      },
      null,
      2,
    ),
  );
  console.log(`\n${shots.length} captures in ${OUT}, manifest: run.json`);
  if (problems.length) console.log(`${problems.length} page error(s) recorded in run.json`);
  await instance.close();
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
