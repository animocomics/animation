# دریافت داده‌های OCR فارسی از Hugging Face

Workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) روی runner گیت‌هاب به Hugging Face وصل می‌شود؛ محدودیت شبکهٔ sandbox روی runner گیت‌هاب اعمال نمی‌شود. push معمولی فقط preflight محدود ۶۴ ردیفی می‌گیرد. اگر GitHub `workflow_dispatch` را روی شاخهٔ کاری نپذیرد، یک فایل درخواست موقت `tools/ocr/full-fetch-request.json` می‌تواند یک بار dataset/limit را برای push تعیین کند؛ پس از اجرای موفق، فایل درخواست را حذف کن تا دانلود کامل ناخواسته تکرار نشود. شناسه‌های فعلی:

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
- `summary.json` و `summary.md` شامل نام ستون‌های تصویر/متن، splitها، تعداد نمونه‌ها، revision و مجوز اعلام‌شده در کارت دیتاست هستند. Workflow متن نمونه‌ها را در log چاپ نمی‌کند؛ فقط schema/count/license را به‌صورت annotation نشان می‌دهد.
- داده در Git commit نمی‌شود. فایل‌های تصویری موقت روی runner هستند و بعد از پایان run حذف می‌شوند.
- Artifact گزارش و تصویر حداکثر ۳ روز می‌مانند. Artifact تصاویر فقط با `include_images=true` بارگذاری می‌شود؛ خوانندگان مخزن ممکن است بتوانند آن را دریافت کنند. اگر حتی یکی از datasetها مجوز مشخص و اعلام‌شده نداشته باشد، workflow بارگذاری image artifact را رد می‌کند.
- نام splitهای اصلی حفظ می‌شوند. پیش‌فرض هر split فقط ۶۴ ردیف را برمی‌دارد؛ این preflight نمونه‌گیری‌شده است، نه آموزش یا benchmark کامل.

## نتیجهٔ preflight فعلی

اجرای موفق GitHub Actions (۶۴ نمونه از هر split) ستون‌ها را این‌طور شناسایی کرد:

- `MrFarahmand/DastKhat`: split `train`، تصویر `image`، برچسب `text`؛ کارت HF مجوز `CC-BY-4.0` گزارش کرد. مخزن GitHub مجوز MIT دارد؛ اختلاف در [`data/lexicon/README-fa.md`](../../data/lexicon/README-fa.md) ثبت شده و برای دادهٔ HF، تا روشن‌شدن اختلاف انتساب CC BY 4.0 را رعایت می‌کنیم.
- `Reza2kn/persian-ocr-double-benchmark`: splitهای `handwriting` و `printed`، تصویر `image` و برچسب `label`؛ مجوز در کارت HF اعلام نشده است. فعلاً از آن برای آموزش یا انتشار تصویرها استفاده نمی‌کنیم تا مجوز و نقش splitها روشن شود.

Workflow دریافت بالا همچنان فقط داده را به‌صورت موقت آماده می‌کند؛ فایل تصویر/برچسب وارد Git یا bundle برنامه نمی‌شود. هیچ داده‌ای از Hugging Face داخل `data/lexicon` کپی نمی‌شود.

## آموزش baseline دست‌خط DastKhat

Job آموزش در workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) با افزودن درخواست یک‌بارهٔ `tools/ocr/train-request.json` به push فعال می‌شود؛ دادهٔ کامل DastKhat را روی runner می‌گیرد و یک مدل CNN+BiLSTM+CTC کوچک را از صفر آموزش می‌دهد. اجرای فعلی با درخواست یک‌بارهٔ `tools/ocr/train-request.json` تنظیم شده است: تمام نمونه‌ها، ۲۰ epoch، batch size برابر ۸ و seed برابر ۴۲. پس از موفقیت، workflow فایل درخواست را حذف می‌کند و وزن‌ها، واژگان، گزارش metrics و انتساب را فقط روی همین شاخه commit می‌کند؛ یک artifact پشتیبان ۳۰روزه هم می‌سازد.

- split validation به‌صورت قطعی و **کاملاً جداشده بر اساس `participant_id`** ساخته می‌شود؛ یک نویسنده هرگز هم در train و هم validation نمی‌آید.
- گزارش `models/ocr/dastkhat/training-metrics.json` شامل CER/WER روی نویسنده‌های نگه‌داشته‌شده، شمار نمونه‌ها/نویسنده‌ها، revision و تنظیمات است. این یک baseline داخلی است، نه benchmark رسمی.
- benchmark `Reza2kn/persian-ocr-double-benchmark` هرگز وارد آموزش، واژگان یا انتخاب checkpoint نمی‌شود: مجوز اعلام نشده و splitهای `handwriting`/`printed` نقش رسمی train/validation/test ندارند. پس از آموزش، workflow آن را جداگانه روی runner موقت ارزیابی می‌کند و فقط CER/WER تجمیعی را نگه می‌دارد؛ تصویر و برچسب نه commit می‌شوند و نه artifact می‌شوند.
- وزن‌ها با انتساب DastKhat و CC BY 4.0 منتشر می‌شوند؛ اختلاف مجوز HF و مخزن GitHub را طبق یادداشت بالا رعایت کنید.
- اجرای محلی: `python tools/ocr/train_crnn.py --data-dir /path/to/prepared-data --output-dir /tmp/dastkhat-model`; برای تشخیص یک خط از وزن commit‌شده: `python tools/ocr/recognize_line.py --image /path/to/line.png`.
