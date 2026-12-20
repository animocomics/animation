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
- `models/ocr/mixed/training-metrics.json` و `summary.md` شمار ردیف‌ها به تفکیک منبع، revision، license field، loss درون‌آموزشی و محدودیت ارزیابی را نگه می‌دارند.
- اعداد Reza2kn در `models/ocr/dastkhat/benchmark-evaluation.json` مربوط به **checkpoint قدیمی DastKhat-only** هستند و ارزیابی مدل ترکیبی نیستند. چون Reza2kn در آموزش مدل جدید استفاده شده، عملکرد مستقل مدل نهایی تا تهیهٔ یک مجموعهٔ سومِ ندیده نامعلوم است.
- فایل‌های خروجی شامل checkpoint پایتون، ONNX با عرض پویا، واژگان و گزارش تجمیعی هستند. Workflow فقط همین artifactهای مدل و گزارش را commit می‌کند؛ دادهٔ خام روی runner می‌ماند و حذف می‌شود.

آموزش دستی از GitHub Actions → **Train experimental mixed Persian OCR** همواره `both` و تمام ردیف‌ها را انتخاب می‌کند. فایل `tools/ocr/mixed-training-request.json` درخواست یک‌بارهٔ آموزش کامل همین شاخه است؛ workflow پس از اجرا آن را مصرف و حذف می‌کند.

## استفادهٔ اختیاری در پلتفرم

در گام «برگه‌های دانش‌آموزان» ویزارد تصحیح، بخش **OCR خطی آزمایشی** به‌صورت انتخابی در دسترس است:

1. یک فایل تصویر یا PDF که در همان آزمون بارگذاری شده انتخاب کنید.
2. PDF در مرورگر به صفحه‌های تصویر تبدیل می‌شود؛ یک projection سادهٔ افقی نوارهای خط را جدا می‌کند و مدل تک‌خطی هر برش را می‌خواند.
3. خروجی خام را با برگه مقایسه کنید و در صورت نیاز کپی یا به‌صورت TXT دریافت کنید.

استنتاج با ONNX Runtime Web و WebAssembly در مرورگر انجام می‌شود؛ فایل طبق روند عادی پلتفرم در فضای کاری خود سامانه نگه‌داری می‌شود و این پنل فایل یا متن را به سرویس AI دیگری ارسال نمی‌کند. خط‌بندی صفحه heuristic است و صفحه‌آرایی/جداسازی سؤال را نمی‌فهمد. **متن OCR خودکار وارد نمره، پروندهٔ تصحیح یا مسیر grade نمی‌شود**؛ جریان فعلی تصحیح و سرویس vision پیش‌فرض جایگزین نشده‌اند. خروجی را به‌عنوان پیش‌نویس بررسی کنید.

مدل ترکیبی هیچ ارزیابی مستقلِ holdout یا CER/WER منتشرشده ندارد؛ بنابراین این قابلیت آزمایشی است و نباید دقت یا آمادگی تولیدی برای آن فرض شود. نتیجهٔ اعتبارسنجی نویسنده‌-جداشدهٔ مدل قدیمی DastKhat نیز فقط متعلق به همان checkpoint است.

## ساخت و بسته‌بندی runtime

`node scripts/prepare-ocr-web-assets.cjs` فایل‌های `onnxruntime-web`، WASM، PDF.js worker/CMaps/font/codec و مدل را از `node_modules/` و `models/ocr/mixed/` به `public/ocr/` کپی می‌کند؛ خروجی‌های کپی‌شده Git-ignored هستند.

- `npm run dev` فایل‌های runtime را پیش از اجرای Next آماده می‌کند.
- `npm run build:source` وجود checkpoint ترکیبی و metadata را الزام می‌کند؛ سپس فایل‌های static در Next standalone و بسته‌های Node/Plesk قرار می‌گیرند.
- بستهٔ Windows و APK نیز از همین فایل‌های `public/ocr/` استفاده می‌کنند؛ bundlerهایشان مدل و فایل‌های WASM/worker را بررسی می‌کنند تا asset مفقود بی‌صدا deploy نشود.
- اجرای محلی آموزش: `python tools/ocr/train_mixed_crnn.py --data-dir /path/to/full-both-fetch --output-dir /tmp/persian-mixed --epochs 20 --batch-size 8 --seed 42`؛ برای خروجی ONNX از `tools/ocr/export_onnx.py` استفاده می‌شود.
