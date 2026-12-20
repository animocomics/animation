# دریافت داده‌های OCR فارسی از Hugging Face

Workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) روی runner گیت‌هاب به Hugging Face وصل می‌شود؛ محدودیت شبکهٔ sandbox روی runner گیت‌هاب اعمال نمی‌شود. تغییر در خود workflow یا ابزار، یک preflight محدود ۶۴ ردیفی اجرا می‌کند؛ دریافت کامل فقط با اجرای دستی و تغییر ورودی‌ها انجام می‌شود. شناسه‌های فعلی:

- دست‌خط DastKhat: `MrFarahmand/DastKhat`
- benchmark چاپی: `Reza2kn/persian-ocr-double-benchmark`

## اجرا

در GitHub → Actions → **Fetch Persian OCR datasets from Hugging Face** → **Run workflow**:

1. `dataset`: یکی از `both`، `dastkhat` یا `printed`.
2. `max_samples_per_split`: به‌طور پیش‌فرض ۶۴ نمونه از هر split می‌گیرد؛ `0` یعنی همهٔ ردیف‌ها.
3. `max_total_gib`: سقف حجم PNGهای آماده‌شده؛ پیش‌فرض ۲ GiB، و `0` یعنی بدون سقف.
4. `include_images`: به‌طور پیش‌فرض خاموش است. برای دریافت artifact حاوی تصویرها و برچسب‌ها باید آگاهانه روشنش کرد.

هر دو مخزن عمومی‌اند و معمولاً `HF_TOKEN` لازم نیست. اگر Hugging Face دسترسی را محدود کرد، یک read token را در GitHub Secrets با نام `HF_TOKEN` بگذار؛ مقدار token در خروجی چاپ نمی‌شود.

## خروجی و حریم داده

- Workflow ردیف‌ها را به‌شکل streaming می‌خواند، نام split اصلی را حفظ می‌کند و image/text را به `datasets/<source>/<split>/` همراه `manifest.jsonl` تبدیل می‌کند.
- `summary.json` و `summary.md` شامل نام ستون‌های تصویر/متن، splitها، تعداد نمونه‌ها، revision و مجوز اعلام‌شده در کارت دیتاست هستند. Workflow متن نمونه‌ها را در log چاپ نمی‌کند.
- داده در Git commit نمی‌شود. فایل‌های تصویری موقت روی runner هستند و بعد از پایان run حذف می‌شوند.
- Artifact گزارش ۳ روز می‌ماند. Artifact تصاویر فقط با `include_images=true` بارگذاری می‌شود و یک روز نگهداری می‌شود؛ خوانندگان مخزن ممکن است بتوانند آن را دریافت کنند. پیش از روشن‌کردن این گزینه، مجوز دیتاست را بررسی کن.
- `printed` همان split منبع است و به `train` تغییر نام داده نمی‌شود. تا وقتی split آموزشی جداگانه تأیید نشده، benchmark چاپی را برای ارزیابی نگه‌دار؛ از دادهٔ آزمون برای آموزش استفاده نکن.

## محدودیت فعلی

این workflow **دریافت و وارسی schema** را انجام می‌دهد، نه آموزش مدل. بعد از نخستین اجرا باید گزارش ستون‌ها، splitها و مجوزها را ببینیم تا loader و split نویسنده‌محور DastKhat را برای pipeline آموزش قطعی کنیم. هیچ داده‌ای از Hugging Face داخل bundle برنامه یا `data/lexicon` کپی نمی‌شود.
