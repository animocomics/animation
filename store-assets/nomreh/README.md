# تصاویر و متن فروشگاه «نمره»

**دارایی‌های مخزن:** `nomreh-store-listing.pdf`، `nomreh-presentation.pdf` و ۳۶ تصویر در همین پوشه قرار دارند. لینک [ریلیز `nomreh-store`](https://github.com/animocomics/animation/releases/tag/nomreh-store) به بستهٔ قبلی اشاره می‌کند؛ نسخهٔ اصلاح‌شدهٔ متن فروشگاه در همین شاخه ساخته شده و هنوز به آن ریلیز بازنشر نشده است. تا تأیید صاحب محصول، PDF محلی را نسخهٔ نهایی/منتشرشده تلقی نکنید.

این پوشه مواد آماده‌سازی برای ثبت برنامه در Google Play، کافه‌بازار و مایکت را دارد — تصویرها، متن، و یک صفحهٔ ارائه. همهٔ تصویرها عکسِ **نسخهٔ در حال اجرای برنامه** هستند، نه طرح.

| فایل | چیست |
| --- | --- |
| `nomreh-store-listing.pdf` | ۳ صفحه: متن فروشگاه (کوتاه، کامل، قابلیت‌ها، پیش از نصب بخوانید) + ۱۲ تصویر فروشگاه با توضیح هرکدام |
| `nomreh-presentation.pdf` | یک صفحهٔ A4 افقی: شش گام کار معلم، برای جلسه و ارائه |
| `store/google/*.png` | ۱۲ تصویر ۱۰۸۰×۱۹۲۰ برای Google Play |
| `store/bazaar/*.png` | همان ۱۲ تصویر، با تایپوگرافی درشت‌تر برای کافه‌بازار |
| `store/myket/*.png` | همان ۱۲ تصویر، با متن جمع‌وجورتر برای مایکت |

## این‌ها چطور ساخته شدند

سه گام، هر سه در همین مخزن. دادهٔ workspace و برگه‌ها برای دمو مصنوعی‌اند؛ تصویرهای خروجی اما capture صفحهٔ واقعیِ برنامهٔ در حال اجرا هستند، نه طرح بازسازی‌شده:

```sh
# ۱ — دادهٔ نمونه (سه کلاس، سه آزمون) از راه لایهٔ ذخیره‌سازی خود برنامه
rm -rf /tmp/shots-data && mkdir -p /tmp/shots-data
NOMREH_DATA_DIR=/tmp/shots-data NOMREH_SECRET_KEY=shots-key npx tsx tools/demo-data.ts

# ۲ — نسخهٔ production (نه `next dev`) و برگه‌های نمونه از راه API خود برنامه
NOMREH_DATA_DIR=/tmp/shots-data NOMREH_SECRET_KEY=shots-key npm run build
NOMREH_DATA_DIR=/tmp/shots-data NOMREH_SECRET_KEY=shots-key npx next start -H 0.0.0.0 -p 3000
BASE=http://127.0.0.1:3000 node tools/sample-papers.cjs

# ۳ — عکس گرفتن، قاب‌بندی سه فروشگاه، و ساختن دو PDF
BASE=http://127.0.0.1:3000 node tools/store-kit/capture-nomreh.cjs --out /tmp/nomreh-store-run
node tools/store-kit/build.cjs --run /tmp/nomreh-store-run --profile tools/store-kit/profiles/nomreh.json
node tools/store-kit/render-listing.cjs --run /tmp/nomreh-store-run --out store-assets/nomreh

# فقط متن صفحهٔ فروشگاه را پس از ویرایش بازسازی کن؛ عکس‌های فعلی از store-assets/nomreh/store/ خوانده می‌شوند
node tools/store-kit/render-listing.cjs --listing-only --out store-assets/nomreh
```

اگر این سندباکسِ محدود است: `npm i --no-save playwright-core @sparticuz/chromium`، بعد
`node tools/nss-stub/build.cjs` و `CHROME_LIB_PATH=/tmp/nomreh-nss-stub` جلوی هر سه دستور عکس‌برداری.
روی کامپیوتر معمولی هیچ‌کدام لازم نیست.

## چه چیزی در همین‌جا تست شد، و چه چیزی نه

| بررسی | نتیجه |
| --- | --- |
| هر ۱۲ صفحه واقعاً رندر شده (نه صفحهٔ سفید) | `capture-nomreh.cjs` هر تصویر را می‌خواند و اگر کمتر از ۲۴ رنگ متمایز داشته باشد بیلد را متوقف می‌کند |
| اندازهٔ خروجی فروشگاه | ۱۰۸۰×۱۹۲۰ برای هر ۳۶ فایل، در `manifest.json` هم ثبت شده |
| متن از کادر A4 بیرون نزند | `render-listing.cjs` هر صفحه را قبل از چاپ اندازه می‌گیرد و با پیام دقیق متوقف می‌شود |
| تصویرها در PDF واقعاً درج شده باشند | `src`های نسبی به data-URI تبدیل می‌شوند؛ ۱۲ شیء تصویر در PDF وجود دارد |
| کارت‌های صفحهٔ ارائه با عکس پر شده باشند | با اسکرین‌شات خود صفحه بررسی شد |
| ثبت در فروشگاه | **انجام نشده** — این پوشه آماده است، ولی من در هیچ فروشگاهی چیزی ثبت نکرده‌ام |

## متن فروشگاه و شفافیت داده

APK Android نسخهٔ کامل برنامه و runtime را در خود دارد؛ برای مدیریت آزمون و فایل‌ها به سرور مدرسه وصل نمی‌شود. دادهٔ کاری در فضای خصوصی همان گوشی می‌ماند، sync میان دستگاه‌ها و backup ابری ندارد و با حذف APK پاک می‌شود. نسخهٔ وب/چندکاربره جداگانه روی سرور محل استقرار اجرا می‌شود و داده‌های آن در مسیر سرور می‌ماند.

در هر دو نسخه برای تصحیح AI، محتوای لازم از برگه و اطلاعات مرتبط با آزمون به Provider پیکربندی‌شده ارسال می‌شود. محل و ماندگاری سمت Provider تابع تنظیمات و قرارداد همان سرویس است؛ تا تأیید صاحب محصول/مدرسه، آن موارد، اطلاعات تماس، مقصد دمو و روش استقرار عمومی همچنان جای‌نگهدارند. ادعای «کاملاً محلی» یا «هیچ داده‌ای از محیط خارج نمی‌شود» نکنید.

منبع متن فروشگاه `tools/store-kit/listing-nomreh.html` است. PDF باید بعد از هر اصلاح از روی همین منبع بازسازی شود. آماده‌بودن PDF به معنی ثبت یا تأیید در فروشگاه نیست.
