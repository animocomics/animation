# راهنمای عکس‌برداری از رابط کاربری «نمره»

این سند دقیقاً همان مراحلی است که با آن تصاویر `presentation/screenshots/` و دو صفحهٔ
`presentation/nomreh-screenshots-deck.pdf` ساخته شد. برای هر ایجنت یا شخص دیگری که می‌خواهد همان
نتیجه را بازتولید کند نوشته شده است — بدون حدس، با دستورهای کامل و دام‌هایی که واقعاً پیش آمدند.

اصل کار: **از برنامهٔ واقعیِ در حال اجرا عکس گرفته می‌شود، نه از طرح.** یک نسخهٔ محلی با دادهٔ نمونه
بالا می‌آید، با حساب معلم وارد می‌شویم، از همان صفحه‌ای که کاربر می‌بیند عکس می‌گیریم و بعد فقط یک قاب
(عنوان + توضیح) دور عکس می‌گذاریم.

---

## ۰. پیش‌نیازها

| مورد | چرا |
|---|---|
| Node ≥ 22 و `npx tsx` | خود برنامه و اسکریپت دادهٔ نمونه |
| `playwright-core` (نسخهٔ ۱.۶۵ به بالا) | کنترل مرورگر؛ خودش مرورگر دانلود نمی‌کند |
| `@sparticuz/chromium` | فایل اجرایی Chromium را از npm می‌آورد (برای محیط‌هایی که دانلود Playwright بسته است) |
| یک مرورگر Chromium/Chrome سیستمی | اگر `@sparticuz` در دسترس نیست |
| `cc` (کامپایلر C) — فقط در محیط محدود | ساخت سه کتابخانهٔ جانشین NSS |

```bash
npm i --no-save playwright-core @sparticuz/chromium
```

> `--no-save` لازم است تا این‌ها وارد `package.json` نشوند؛ ابزار عکس‌برداری بخشی از برنامه نیست.

---

## ۱. دادهٔ نمونه در یک پوشهٔ جدا

**هرگز روی دادهٔ واقعی عکس نگیر.** دادهٔ نمونه در یک پوشهٔ موقت نوشته می‌شود:

```bash
rm -rf /tmp/shots-data && mkdir -p /tmp/shots-data
NOMREH_DATA_DIR=/tmp/shots-data \
NOMREH_SECRET_KEY=shots-key \
npx tsx tools/demo-data.ts
# → sample workspace written for teacher: 3 exams, 3 classes
```

`tools/demo-data.ts` سه کار می‌کند:

1. سه کلاس (دهم ریاضی ۱، یازدهم تجربی ۲، دوازدهم انسانی ۱) با ۱۰ دانش‌آموز در کلاس اول می‌سازد.
2. سه آزمون و ۱۵ برگه را **از راه لایهٔ ذخیره‌سازی خود برنامه** (`saveWorkspace`) می‌نویسد؛ بنابراین
   چیزی که بعداً روی صفحه دیده می‌شود، واقعاً خروجی همان کد است.
3. اتصال مدل را «ذخیره‌شده» علامت می‌زند تا نشانگر بالای صفحه «سرویس متصل است» باشد، همان‌طور که در یک
   نصب پیکربندی‌شده است. مقدار ذخیره‌شده یک **جانگهدار** است (`sample-workspace-placeholder-not-a-credential`)،
   نه کلید واقعی، و با کلید رمزی موقتِ همان پوشه رمز می‌شود.

اسکریپت اگر `NOMREH_DATA_DIR` خالی باشد یا داخل مخزن اشاره کند، اجرا نمی‌شود.

شناسه‌هایی که بعداً لازم می‌شوند:

| شناسه | چیست |
|---|---|
| `exam-mid-10a` | آزمون میان‌ترم ریاضی ۱ (چهار سؤال، مجموع بارم ۱۰) |
| `cls-10a` | کلاس دهم ریاضی ۱ |
| `stored-4011201` … `stored-4011207` | شناسهٔ فایل برگهٔ هر دانش‌آموز (هنوز خالی است) |

---

## ۲. اجرای برنامه — حتماً نسخهٔ production، نه `dev`

این مهم‌ترین دام است. در حالت `next dev` صفحه پوستهٔ برنامه را نشان می‌دهد ولی محتوا در حالت
«فضای کاری امن شما آماده می‌شود» گیر می‌کند، چون ماژول کلاینت تا کامل‌شدن hydration اجرا نمی‌شود؛
عکس نتیجه یک اسپینر است.

```bash
npm run build:source
npm run build:assets
NOMREH_DATA_DIR=/tmp/shots-data NOMREH_SECRET_KEY=shots-key HOSTNAME=0.0.0.0 PORT=3000 node .next/standalone/server.js
```

`npm run build` در این مخزن عمداً no-op است و `next start` با خروجی standalone مسیر اجرای مستند نیست؛ برای capture از فایل ساخته‌شدهٔ standalone استفاده کنید.

بررسی سلامت:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/login   # باید 200 باشد
```

---

## ۳. برگه‌های نمونه (وگرنه ستون «برگهٔ اصلی» جای خالی نشان می‌دهد)

دادهٔ نمونه فایل برگه ندارد، پس صفحهٔ بازبینی پیام «فایل اصلی روی سرور موجود نیست» می‌دهد. برای اینکه
ترفند یا تصویر ساختگی وارد نشود، برگه‌ها هم **از راه همان API خود برنامه** بارگذاری می‌شوند:

```bash
BASE=http://127.0.0.1:3000 node tools/sample-papers.cjs
# stored-4011201.jpg … upload 201
```

این اسکریپت:

1. با `POST /api/auth/login` وارد می‌شود (کوکی نشست در context ذخیره می‌شود).
2. با یک صفحهٔ مرورگر، یک برگهٔ پاسخ فارسی (سرصفحهٔ مدرسه، نام و کد دانش‌آموز، چهار سؤال و پاسخ
   دست‌نویس‌نما) می‌کشد و به JPEG تبدیل می‌کند.
3. فایل را با `POST /api/files` و `multipart` با فیلدهای `id=stored-<کد>` و `file` می‌فرستد —
   همان مسیری که `lib/file-store.ts` در خود برنامه استفاده می‌کند.

---

## ۴. عکس‌برداری

```bash
BASE=http://127.0.0.1:3000 node tools/capture-screenshots.cjs
```

### تنظیمات دقیق

| تنظیم | مقدار | چرا |
|---|---|---|
| viewport | `1440 × 900` | اندازهٔ نمایش روی لپ‌تاپ معمولی؛ چیدمان سه‌ستونهٔ بازبینی در آن کامل است |
| deviceScaleFactor | `2` | فایل نهایی ۲۸۸۰ پیکسل عرض؛ در چاپ و روی پروژکتور خوانا |
| locale | `fa-IR` | قالب اعداد و تاریخ فارسی |
| timezoneId | `Asia/Tehran` | تاریخ‌ها با وقت ایران |
| colorScheme | `light` | تم روشن، همان چیزی که در ارائه است |
| args | `chromium.args` از `@sparticuz/chromium` | شامل `--no-sandbox`، `--no-zygote`، `--headless='shell'`، `--disable-dev-shm-usage` |
| منتظر ماندن | `document.fonts.ready` + `900ms` | قلم وزیرمتن و shift چیدمان تمام شود |

### ورود

```js
await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
await page.fill('input[name="username"]', "teacher");
await page.fill('input[name="password"]', "123456789");
await Promise.all([
  page.waitForURL((url) => !url.pathname.startsWith("/login")),
  page.click("button.login-submit"),          // ← نه button[type="submit"]
]);
```

**دام:** دکمهٔ ورود `type="submit"` ندارد و فقط به‌خاطر جایگاهش در فرم submit است، پس انتخابگر
`button[type="submit"]` هیچ‌وقت پیدا نمی‌شود و بعد از ۳۰ ثانیه timeout می‌دهد. کلاس `.login-submit` را
هدف بگیر.

حساب‌ها: `teacher` / `admin` / `knowledge`، رمز همه `123456789` (فقط در نصب تازه).

### گرفتن هر فریم

```js
await page.goto(`${BASE}${url}`, { waitUntil: "networkidle", timeout: 120000 });
await page.waitForSelector(waitFor, { timeout: 60000 }).catch(() => {});
await page.evaluate(() => document.fonts.ready);
 /* برنامه محتوای خودش را در یک ناحیهٔ اسکرول‌شونده می‌ریزد، نه در پنجره */
await page.evaluate((top) => {
  document.querySelector(".page-content")?.scrollTo({ top });
  window.scrollTo({ top });
}, scrollTo);
await page.waitForTimeout(900);
await page.screenshot({ path: out });   // بدون fullPage
```

**دام:** `window.scrollTo` تنها کافی نیست؛ بعضی نماها در `.page-content` اسکرول می‌شوند. اگر هم لازم شد
که بخش پایین صفحه (مثل فهرست برگه‌ها) در کادر بیفتد، `scrollTo: 330` بده — نه `fullPage`، چون آن کل
ارتفاع صفحه را می‌گیرد و در قاب ارائه بی‌فایده است.

### فهرست فریم‌ها

| فایل | نشانی | نکته |
|---|---|---|
| `00-login` | `/login` | قبل از ورود گرفته می‌شود |
| `01-dashboard` | `/` | |
| `02-exams` | `/exams` | |
| `03-exam-detail` | `/exams/exam-mid-10a` | |
| `04-review` | `/review` | برگهٔ اصلی باید بارگذاری شده باشد (مرحلهٔ ۳) |
| `05-reports` | `/reports` | ارتفاع واقعی ۱۶۳۰ پیکسل؛ نسخهٔ کامل در `05-reports-full.png` |
| `06-grading-wizard` | `/grading` | |
| `09-wizard-questions` | `/grading?exam=exam-mid-10a&step=2` | |
| `10-wizard-upload` | `/grading?exam=exam-mid-10a&step=3` | |
| `10b-upload-list` | همان + `scrollTo: 330` | فهرست پرشدهٔ برگه‌ها |
| `11-wizard-run` | `/grading?exam=exam-mid-10a&step=4` | |
| `07-classes` | `/classes` | |
| `13-knowledge` | `/knowledge` | |
| `14-settings` | `/settings` | |
| `08-admin` | `/admin` | با حساب `admin` در یک context جدا |

پنل مدیر در یک **context جداگانه** گرفته می‌شود تا نشست معلم وسط کار عوض نشود.

---

## ۵. کارنامهٔ چاپی (خروجی خود برنامه)

دکمهٔ «چاپ کارنامه» یک پنجرهٔ تازه با سند کامل باز می‌کند (`printStudentReport` در `lib/export.ts`).
عکس از همان پنجره گرفته می‌شود، نه از یک طرح دوباره:

```bash
BASE=http://127.0.0.1:3000 node tools/capture-report-card.cjs
```

```js
await page.goto(`${BASE}/review?exam=exam-mid-10a&submission=sub-4011206`);  // برگهٔ تأییدشده
const [card] = await Promise.all([
  context.waitForEvent("page"),
  page.getByRole("button", { name: /چاپ کارنامه/ }).click(),
]);
await card.setViewportSize({ width: 900, height: await card.evaluate(() => document.body.scrollHeight + 24) });
await card.screenshot({ path: "12-report-card.png" });
```

**دام:** پنجرهٔ چاپ خودش `window.print()` صدا می‌زند؛ در headless دیالوگ چاپی باز نمی‌شود و کاری
نمی‌کند. ارتفاع را از `body.scrollHeight` بگیر تا نصف صفحه سفید پایین نماند.

---

## ۶. برش صفحهٔ گزارش

`/reports` بلندتر از یک صفحه است. `node tools/crop-screenshots.cjs` نسخهٔ کامل را به‌عنوان
`05-reports-full.png` نگه می‌دارد و نسخهٔ ۹۰۰ پیکسلی را برای ارائه می‌سازد.

```bash
node tools/crop-screenshots.cjs
```

روشش: تصویر را در یک صفحهٔ HTML با ارتفاع بریده‌شده می‌گذارد، viewport را همان‌قدر می‌کند و از صفحه
عکس می‌گیرد (نه از عنصر — عکس‌گرفتن از عنصرِ بلندتر از viewport بریده می‌شود).

---

## ۷. دو صفحهٔ ارائه

```bash
node presentation/build-screenshot-deck.cjs
# nomreh-screenshots-page-1.png / page-2.png / nomreh-screenshots-deck.pdf
```

ساختار: هر صفحه A4 افقی است (`1123 × 794` پیکسل CSS ≈ ۲۹۷×۲۱۰ میلی‌متر)، رندر با Chromium و بعد
`page.pdf()` با `printBackground: true` و `margin: 0`. برای اینکه واقعاً دو صفحه شود:

```css
@page { size: 1123px 794px; margin: 0 }
.page { break-after: page }
.page:last-child { break-after: auto }
```

### برش هر تصویر داخل کارت

یک اسکرین‌شات ۱۴۴۰×۹۰۰ اگر کامل داخل کارتی به عرض ~۴۰۰ پیکسل برود، هیچ عددی خوانا نمی‌ماند. پس:

1. **نسبت برش = نسبت کادر تصویر.** اگر کارت ۱.۸۸:۱ است، برش هم ۱.۸۸:۱ گرفته می‌شود و
   `object-fit: cover` دیگر چیزی نمی‌برد.
2. **عرض برش = عرض کامل ستون محتوا (۱۱۴۰ پیکسل از ۱۴۴۰).** یعنی نوار کنارِ خود برنامه (۲۹۰ پیکسل
   تیره سمت راست) در عکس نمی‌آید، ولی هیچ خطی از متن هم نصف نمی‌شود — برش فقط عمودی است.
3. برش با `canvas` انجام می‌شود، چون `--disable-web-security` در آرگومان‌های Chromium است و
   `canvas.toDataURL()` روی تصویر `file://` خطا نمی‌دهد:

```js
const scale = img.naturalWidth / cssWidth;      // عکس‌ها ۲× هستند
canvas.width  = Math.round(box.width  * scale);
canvas.height = Math.round(box.height * scale);
ctx.drawImage(img, spot.x * scale, spot.y * scale, box.width * scale, box.height * scale, 0, 0, canvas.width, canvas.height);
```

**دام:** برای هر فایل باید عرض CSS درست را بدهی (`1440` برای اسکرین‌شات‌های صفحه، `900` برای کارنامه).
اگر ثابت بگذاری، برش کارنامه بی‌ربط می‌شود.

**دام:** کارت‌ها را با `grid-template-rows: 1fr 1fr` و `minmax(0, 1fr)` بچین و تصویر را
`position: absolute; inset: 0` بگذار؛ وگرنه نسبت تصویر کارت را از صفحه بیرون می‌زند و ردیف پایین
از پایین صفحه می‌زند بیرون (همان چیزی که اول بار افتاد).

### بررسی نتیجه

```bash
# تعداد صفحه و اندازهٔ کاغذ
python3 -c "
d=open('presentation/nomreh-screenshots-deck.pdf','rb').read()
print('pages:', d.count(b'/Type /Page') - d.count(b'/Type /Pages'))
import re; print('mediabox:', re.search(rb'/MediaBox \[([^\]]*)\]', d).group(1))"
# pages: 2 / mediabox: b'0 0 792 612'   ← 792×612 نقطه = A4 افقی

# ابعاد هر PNG
python3 -c "
import struct; d=open('presentation/nomreh-screenshots/page-1.png','rb').read(33)
print(struct.unpack('>II', d[16:24]))"
```

---

## ۸. محیط محدود (بدون `libnss3` / `libnspr4`)

اگر Chromium با این خطا بالا نیامد:

```
error while loading shared libraries: libnspr4.so: cannot open shared object file
```

یعنی سیستم کتابخانه‌های NSS/NSPR را ندارد و `apt` هم در دسترس نیست. راه‌حل: سه کتابخانهٔ جانشین
که فقط همان نمادهایی را صادر می‌کنند که Chromium می‌خواهد:

```bash
node tools/nss-stub/build.cjs /tmp/nss-stub
# built libnspr4.so / libnss3.so / libnssutil3.so
LD_LIBRARY_PATH=/tmp/nss-stub /tmp/chromium --version    # Chromium 158.x
```

و بعد همان مسیر را به Playwright بده — **باید داخل `env` اجرای مرورگر باشد**، نه فقط در shell،
چون Playwright خودش پروسه را با env مشخص اجرا می‌کند:

```js
await chromium.launch({
  executablePath: await sparticuz.executablePath(),
  args: sparticuz.args,
  headless: true,
  env: { ...process.env, LD_LIBRARY_PATH: "/tmp/nss-stub" },   // ← همین‌جا
});
```

نسخه‌بندی نمادها مهم است: Chromium به `NSS_3.2` … `NSS_3.30` و `NSSUTIL_3.12.3` نیاز دارد و نسخه‌اسکریپت
`tools/nss-stub/*.ver` همین‌ها را می‌سازد. اگر نسخه‌ای جا بیفتد، خطای
`undefined symbol: … , version NSS_3.x` می‌گیری.

جایگزین‌ها که **جواب ندادند** و دوباره امتحان نکن: `@sparticuz/chromium` بدون NSS،
`chrome-headless-shell`، Playwright با مرورگر خودش، و دانلود مستقیم از `release-assets.githubusercontent.com`
(اتصال TLS قطع می‌شود؛ فقط `api.github.com` و npm در دسترس‌اند).

---

## ۹. چه چیزی را بررسی کن تا مطمئن شوی «واقعی» است

- بعد از هر عکس، لاگ را چک کن: اگر نوشت `logged in as teacher → http://…` و طول صفحه بیشتر از ارتفاع
  viewport بود، محتوا رندر شده است.
- اگر در تصویر پیام «فضای کاری امن شما آماده می‌شود» دیدی، hydration کامل نشده: نسخهٔ production را
  اجرا کن، نه `dev`.
- اگر در صفحهٔ بازبینی «فایل اصلی روی سرور موجود نیست» دیدی، مرحلهٔ ۳ (بارگذاری برگه) اجرا نشده است.
- اگر نشانگر بالای صفحه «سرویس غیرفعال» است، مرحلهٔ ۱ با `NOMREH_SECRET_KEY` اجرا نشده یا پوشهٔ داده
  عوض شده است.
- هیچ عددی در ارائه دستی نوشته نشده؛ اگر عددی با دادهٔ نمونه نمی‌خواند، یعنی عکس از نمونهٔ دیگری است.

## ۱۰. چیزهایی که نباید انجام شود

- عکس‌گرفتن از دادهٔ واقعی مدرسه؛ همیشه `NOMREH_DATA_DIR` موقت.
- کشیدن ماکت یا بازسازی رابط به‌جای عکس.
- نوشتن کلید واقعی در دادهٔ نمونه، `.env` یا مخزن. جانگهدار برای نمایش وضعیت کافی است.
- `fullPage: true` برای کارت‌های ارائه (تصویر بی‌فایده بلند می‌شود).
- چسباندن `CHROME_LIB_PATH` فقط به shell و نه به `env` مرورگر.
