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

آموزش دستی از GitHub Actions → **Train experimental mixed Persian OCR** همواره `both` و تمام ردیف‌ها را انتخاب می‌کند. فایل `tools/ocr/mixed-training-request.json` درخواست یک‌بارهٔ آموزش کامل همین شاخه است؛ workflow پس از اجرا آن را مصرف و حذف می‌کند.

## جایگاه در محصول

آموزش، دریافت داده و بررسی داخلی مدل کاملاً در پس‌زمینهٔ workflowهای توسعه انجام می‌شود. هیچ پنل، دکمه، پیشرفت آموزش، نسخهٔ مدل یا جزئیات فنی OCR به معلم یا دانش‌آموز نمایش داده نمی‌شود؛ مسیر عادی تصحیح و تجربهٔ کاربر تغییر نکرده است.

کد استنتاج محلی از مسیر نمره‌دهی جداست و فعلاً هیچ transcription آن به provider، پاسخ، تصحیح یا نمره وارد نمی‌شود. چون همهٔ ردیف‌ها طبق درخواست در آموزش استفاده می‌شوند، برای مدل ترکیبی holdout مستقل یا CER/WER نداریم؛ بنابراین فعال‌کردن آن در تصمیم نمره‌دهی یا ادعای افزایش دقت/سرعت، تا ارزیابی روی دادهٔ سومِ ندیده و سنجش هزینه/زمان مجاز نیست. این جداسازی از نمایش خروجی آزمایشی یا مصرف بی‌فایدهٔ درخواست‌های provider جلوگیری می‌کند.

## ساخت و بسته‌بندی runtime

`node scripts/prepare-ocr-web-assets.cjs` فایل‌های `onnxruntime-web`، WASM، PDF.js worker/CMaps/font/codec و مدل را از `node_modules/` و `models/ocr/mixed/` به `public/ocr/` کپی می‌کند؛ خروجی‌های کپی‌شده Git-ignored هستند.

- `npm run dev` فایل‌های runtime را پیش از اجرای Next آماده می‌کند.
- `npm run build:source` وجود checkpoint ترکیبی و metadata را الزام می‌کند؛ سپس فایل‌های static در Next standalone و بسته‌های Node/Plesk قرار می‌گیرند.
- بستهٔ Windows و APK نیز از همین فایل‌های `public/ocr/` استفاده می‌کنند؛ bundlerهایشان مدل و فایل‌های WASM/worker را بررسی می‌کنند تا asset مفقود بی‌صدا deploy نشود.
- اجرای محلی آموزش: `python tools/ocr/train_mixed_crnn.py --data-dir /path/to/full-both-fetch --output-dir /tmp/persian-mixed --epochs 20 --batch-size 8 --seed 42`؛ برای خروجی ONNX از `tools/ocr/export_onnx.py` استفاده می‌شود.
