# دریافت داده‌های OCR فارسی از Hugging Face

Workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) روی runner گیت‌هاب به Hugging Face وصل می‌شود؛ محدودیت شبکهٔ sandbox روی runner گیت‌هاب اعمال نمی‌شود. push معمولی فقط preflight محدود ۶۴ ردیفی می‌گیرد. اگر GitHub `workflow_dispatch` را روی شاخهٔ کاری نپذیرد، یک فایل درخواست موقت `tools/ocr/full-fetch-request.json` می‌تواند یک بار dataset/limit را برای push تعیین کند؛ پس از اجرای موفق، فایل درخواست را حذف کن تا دانلود کامل ناخواسته تکرار نشود. شناسه‌های فعلی:

- دست‌خط DastKhat: `MrFarahmand/DastKhat`
- benchmark چاپی: `Reza2kn/persian-ocr-double-benchmark`

## اجرا

در GitHub → Actions → **Fetch Persian OCR datasets from Hugging Face** → **Run workflow**:

1. `dataset`: یکی از `both`، `dastkhat` یا `printed`.
2. `max_samples_per_split`: به‌طور پیش‌فرض ۶۴ نمونه از هر split می‌گیرد؛ `0` یعنی همهٔ ردیف‌ها.
3. `max_total_gib`: سقف حجم PNGهای آماده‌شده؛ پیش‌فرض ۲ GiB، و `0` یعنی بدون سقف. در ارزیابی کامل، تصویرهای موقت به ارتفاع ورودی مدل (۴۸ پیکسل)، خاکستری و با عرض سازگار با stride مدل resize می‌شوند تا فضای runner کنترل شود.
4. `include_images`: به‌طور پیش‌فرض خاموش است. برای دریافت artifact حاوی تصویرها و برچسب‌ها باید آگاهانه روشنش کرد.
5. `evaluate_benchmark`: به‌طور پیش‌فرض خاموش است. برای ارزیابی کامل checkpoint موجود، `dataset=printed`، `max_samples_per_split=0` و `include_images=false` بگذارید؛ هر دو گروه منبع جداگانه گزارش می‌شوند و وارد آموزش نمی‌شوند.

هر دو مخزن عمومی‌اند و معمولاً `HF_TOKEN` لازم نیست. اگر Hugging Face دسترسی را محدود کرد، یک read token را در GitHub Secrets با نام `HF_TOKEN` بگذار؛ مقدار token در خروجی چاپ نمی‌شود.

## خروجی و حریم داده

- Workflow ردیف‌ها را به‌شکل streaming می‌خواند، نام split اصلی را حفظ می‌کند و image/text را به `datasets/<source>/<split>/` همراه `manifest.jsonl` تبدیل می‌کند.
- `summary.json` و `summary.md` شامل نام ستون‌های تصویر/متن، splitها، تعداد نمونه‌ها، revision و مجوز اعلام‌شده در کارت دیتاست هستند؛ هنگام شکست نیز گزارش metadata ناقص و نوع خطا را حفظ می‌کنند. Workflow متن نمونه‌ها را در log چاپ نمی‌کند؛ فقط schema/count/license را به‌صورت annotation نشان می‌دهد.
- برای ارزیابی checkpoint، تصویر موقت به ارتفاع ۴۸ پیکسل و grayscale تبدیل می‌شود؛ نسبت تصویر و ابعاد اصلی manifest حفظ می‌شوند و این resize فقط حجم ذخیره‌سازی runner را کم می‌کند.
- داده در Git commit نمی‌شود. فایل‌های تصویری موقت روی runner هستند و بعد از پایان run حذف می‌شوند.
- Artifact گزارش و تصویر حداکثر ۳ روز می‌مانند. Artifact تصاویر فقط با `include_images=true` بارگذاری می‌شود؛ خوانندگان مخزن ممکن است بتوانند آن را دریافت کنند. اگر حتی یکی از datasetها مجوز مشخص و اعلام‌شده نداشته باشد، workflow بارگذاری image artifact را رد می‌کند.
- نام splitهای اصلی حفظ می‌شوند. پیش‌فرض هر split فقط ۶۴ ردیف را برمی‌دارد؛ این preflight نمونه‌گیری‌شده است، نه آموزش یا benchmark کامل.

## نتیجهٔ preflight فعلی

اجرای موفق GitHub Actions (۶۴ نمونه از هر split) ستون‌ها را این‌طور شناسایی کرد:

- `MrFarahmand/DastKhat`: split `train`، تصویر `image`، برچسب `text`؛ کارت HF مجوز `CC-BY-4.0` گزارش کرد. مخزن GitHub مجوز MIT دارد؛ اختلاف در [`data/lexicon/README-fa.md`](../../data/lexicon/README-fa.md) ثبت شده و برای دادهٔ HF، تا روشن‌شدن اختلاف انتساب CC BY 4.0 را رعایت می‌کنیم.
- `Reza2kn/persian-ocr-double-benchmark`: splitهای `handwriting` و `printed`، تصویر `image` و برچسب `label`؛ کارت HF مجوز مشخصی گزارش نمی‌کند. این داده فقط برای ارزیابی بیرونیِ موقت روی runner استفاده می‌شود؛ فایل خام منتشر یا commit نمی‌شود. نام دو split گروه منبع را نشان می‌دهد، نه نقش رسمی train/validation/test.

Workflow دریافت بالا همچنان فقط داده را به‌صورت موقت آماده می‌کند؛ فایل تصویر/برچسب وارد Git یا bundle برنامه نمی‌شود. هیچ داده‌ای از Hugging Face داخل `data/lexicon` کپی نمی‌شود.

## آموزش baseline دست‌خط DastKhat

Job آموزش در workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) فقط با افزودن عمدی درخواست یک‌بارهٔ `tools/ocr/train-request.json` به push فعال می‌شود؛ دادهٔ کامل DastKhat را می‌گیرد و یک مدل CNN+BiLSTM+CTC کوچک را از صفر آموزش می‌دهد. آموزش فعلی با تمام نمونه‌ها، ۲۰ epoch، batch size برابر ۸ و seed برابر ۴۲ انجام شده و درخواست مصرف شده است؛ برای baseline موجود آموزش را بی‌دلیل دوباره اجرا نکن. پس از هر اجرای عمدی، workflow درخواست را حذف و خروجی‌ها را فقط روی همین شاخه ثبت می‌کند.

- split validation به‌صورت قطعی و **کاملاً جداشده بر اساس `participant_id`** ساخته می‌شود؛ یک نویسنده هرگز هم در train و هم validation نمی‌آید.
- گزارش `models/ocr/dastkhat/training-metrics.json` شامل CER/WER روی نویسنده‌های نگه‌داشته‌شده، شمار نمونه‌ها/نویسنده‌ها، revision و تنظیمات است. این یک baseline داخلی است، نه benchmark رسمی.
- benchmark `Reza2kn/persian-ocr-double-benchmark` فقط به‌عنوان ارزیابی بیرونی از checkpoint آموزش‌دیده روی DastKhat استفاده می‌شود؛ گروه‌های `handwriting` و `printed` جداگانه گزارش می‌شوند. benchmark وارد آموزش، واژگان یا انتخاب checkpoint نمی‌شود و تصویر، برچسب و پیش‌بینی نمونه‌ای در artifact یا Git نگه‌داری نمی‌شوند؛ فقط آمار تجمیعی CER/WER ثبت می‌شود.
- وزن‌ها با انتساب DastKhat و CC BY 4.0 منتشر می‌شوند؛ اختلاف مجوز HF و مخزن GitHub را طبق یادداشت بالا رعایت کنید.
- اجرای محلی: `python tools/ocr/train_crnn.py --data-dir /path/to/prepared-data --output-dir /tmp/dastkhat-model`; برای تشخیص یک خط از وزن commit‌شده: `python tools/ocr/recognize_line.py --image /path/to/line.png`.
