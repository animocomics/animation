# OCR فارسی: دریافت داده، آموزش و مسیر آزمایشی پلتفرم

## منابع داده و دریافت

Workflow [`fetch-hf-ocr-data.yml`](../../.github/workflows/fetch-hf-ocr-data.yml) داده را به‌صورت streaming می‌خواند و تصویرها و manifestها را فقط در فضای موقت runner نگه می‌دارد:

- DastKhat: `MrFarahmand/DastKhat`، split `train`، ستون‌های `image` و `text`. کارت Hugging Face مجوز `CC-BY-4.0` گزارش کرده است؛ اختلاف آن با مجوز MIT مخزن در [`data/lexicon/README-fa.md`](../../data/lexicon/README-fa.md) ثبت شده است.
- Reza2kn: `Reza2kn/persian-ocr-double-benchmark`، گروه‌های `handwriting` و `printed`، ستون‌های `image` و `label`. کارت این مجموعه مجوز مشخصی گزارش نمی‌کند؛ این وضعیت به‌عنوان مجوز قطعی تفسیر نمی‌شود.

در دریافت کامل، تصاویر به خاکستری و ارتفاع ۴۸ پیکسل resize می‌شوند؛ اندازهٔ اصلی در manifest می‌ماند. دادهٔ خام، تصویر، برچسب و پیش‌بینی نمونه‌ای وارد Git یا بستهٔ برنامه نمی‌شوند. گزارش metadata شامل split، شمار ردیف‌ها، revision و مجوز گزارش‌شده است. اجرای معمول preflight محدود است؛ برای آموزش از workflow جداگانهٔ زیر استفاده می‌شود.

## آموزش مدل ترکیبی

Workflow [`train-mixed-persian-ocr.yml`](../../.github/workflows/train-mixed-persian-ocr.yml) تمام ردیف‌های DastKhat و **تمام ردیف‌های هر دو گروه Reza2kn** را در یک مدل CNN+BiLSTM+CTC وارد می‌کند. Loader کامل‌بودن fetch، provenance، مجوز گزارش‌شدهٔ DastKhat، شمار manifestها، تصویرهای ۴۸ پیکسلی و خالی‌نبودن transcriptionها کنترل می‌کند؛ ردیف ناقص باعث شکست می‌شود، نه حذف خاموش.

- تنظیم پیش‌فرض: seed `42`، batch size `8`، ۲۰ epoch، CPU.
- همهٔ ردیف‌های انتخاب‌شده برای آموزش استفاده می‌شوند؛ هیچ holdout، اعتبارسنجی مستقل یا CER/WER برای این checkpoint گزارش نمی‌شود.
- `training-metrics.json` revision، انتساب، license metadata، شمار ردیف‌ها و loss را نگه می‌دارد؛ `summary.md` خلاصهٔ شمارها، loss و محدودیت‌های ارزیابی را نشان می‌دهد.
- اعداد Reza2kn در `models/ocr/dastkhat/benchmark-evaluation.json` مربوط به **checkpoint قدیمی DastKhat-only** هستند و ارزیابی مدل ترکیبی نیستند. چون Reza2kn در آموزش مدل جدید استفاده شده، عملکرد مستقل مدل نهایی تا تهیهٔ یک مجموعهٔ سومِ ندیده نامعلوم است.
- فایل‌های خروجی شامل checkpoint پایتون، ONNX با عرض پویا، واژگان و گزارش تجمیعی هستند. Workflow فقط همین artifactهای مدل و گزارش را commit می‌کند؛ دادهٔ خام روی runner می‌ماند و حذف می‌شود.

برای شروع آموزش جدید، workflow را از GitHub Actions → **Train experimental mixed Persian OCR** دستی اجرا کنید؛ workflow همواره `both` و تمام ردیف‌ها را انتخاب می‌کند. درخواست یک‌بارهٔ خودکار حذف شده تا push کد OCR ناخواسته یک job چندساعتهٔ جدید راه نیندازد.

### ذخیره و ادامهٔ آموزش

- `training-resume.pt` پس از مقداردهی اولیه و **پس از هر batch/optimizer-step کامل‌شده** به‌صورت اتمی و با flush دیسک نوشته می‌شود؛ شامل وزن‌ها، optimizer، حالت RNG، شمارهٔ epoch/batch، loss تجمیعی، پیکربندی و fingerprint داده است. resume در میانهٔ epoch از همان batch بعدی ادامه می‌دهد؛ checkpointهای نسخهٔ قدیمیِ مرز-epoch هم به‌صورت خودکار خوانده می‌شوند. تغییر revision، ردیف‌ها، seed، batch size یا تعداد epoch باعث رد resume می‌شود.
- با دریافت SIGINT/SIGTERM، trainer در مرز امن batch آخرین optimizer-step کامل را نگه می‌دارد و خارج می‌شود. مرحلهٔ `always()` در workflow پس از موفقیت، خطا، لغو یا timeout تلاش می‌کند checkpoint و `training-progress.json` را در artifact `mixed-persian-ocr-resume-<run-id>` برای ۹۰ روز آپلود کند؛ سپس همان artifact را دانلود و بایت‌به‌بایت بررسی می‌کند. فقط state مدل/optimizer و فرادادهٔ تجمیعی ذخیره می‌شوند؛ تصویرها و transcriptionها آپلود نمی‌شوند.
- برای ادامه، workflow را دستی اجرا و `resume_run_id` را برابر شناسهٔ اجرای قبلیِ دارای artifact تأییدشده بگذارید؛ `epochs`، `batch_size` و `seed` را تغییر ندهید. اجرا داده‌ها را دوباره از منبع می‌گیرد، کامل‌بودن و fingerprint آن را بررسی و optimizer/RNG را بازیابی می‌کند؛ سپس از batch بعدی (یا از epoch بعدی برای artifact نسخهٔ قدیمی) ادامه می‌دهد.
- برای سرعت ورودی، loader از batchهای نزدیک‌عرض (کاهش padding) و LRU cache محدود به ۵۱۲ MiB برای تصویرهای grayscale استفاده می‌کند؛ cache فقط در حافظهٔ runner است و در artifact نمی‌رود. تعداد hit/miss و حافظهٔ مصرف‌شده به‌شکل تجمیعی گزارش می‌شوند.
- artifact نهایی مدل فقط پس از تکمیل همهٔ epochها و عبور از بررسی‌های بعدی منتشر می‌شود. لغو عادی و timeout فرصت cleanup/upload دارند؛ نابودی ناگهانی runner پیش از اجرای مرحلهٔ cleanup خارج از تضمین GitHub Actions است، پس run را تا زمانی که summary تأیید artifact را نشان نداده «قابل resume» فرض نکنید. `cancel-in-progress: false` نیز مانع لغو خودکار اجرای فعال به‌خاطر push/dispatch تازه می‌شود.

## جایگاه در محصول

آموزش، دریافت داده و بررسی داخلی مدل کاملاً در پس‌زمینهٔ workflowهای توسعه انجام می‌شود. هیچ پنل، دکمه، پیشرفت آموزش، نسخهٔ مدل یا جزئیات فنی OCR به معلم یا دانش‌آموز نمایش داده نمی‌شود؛ مسیر عادی تصحیح و تجربهٔ کاربر تغییر نکرده است.

کد استنتاج محلی از مسیر نمره‌دهی جداست و فعلاً هیچ transcription آن به provider، پاسخ، تصحیح یا نمره وارد نمی‌شود. چون همهٔ ردیف‌ها طبق درخواست در آموزش استفاده می‌شوند، برای مدل ترکیبی holdout مستقل یا CER/WER نداریم؛ بنابراین فعال‌کردن آن در تصمیم نمره‌دهی یا ادعای افزایش دقت/سرعت، تا ارزیابی روی دادهٔ سومِ ندیده و سنجش هزینه/زمان مجاز نیست. این جداسازی از نمایش خروجی آزمایشی یا مصرف بی‌فایدهٔ درخواست‌های provider جلوگیری می‌کند.

## انتشار داخلی

Workflow مدل و گزارش تجمیعی را در شاخهٔ کد و artifact همان اجرا ثبت می‌کند؛ فایل‌ها وارد `public/`، bundle برنامه یا رابط کاربر نمی‌شوند. build عادی پلتفرم برای داشتن این checkpoint وابسته نیست. استنتاج در مسیر تصحیح فعال نشده است، چون همهٔ ردیف‌ها برای آموزش مصرف شده‌اند و دقت مستقل، زمان پاسخ و صرفه‌جویی provider هنوز روی دادهٔ ندیده اندازه‌گیری نشده‌اند.
