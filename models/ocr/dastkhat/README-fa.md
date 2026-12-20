# مدل پایهٔ تشخیص دست‌خط فارسی DastKhat

این پوشه خروجیِ مدل CRNN+BiLSTM+CTC است که workflow گیت‌هاب از روی تمام split آموزشی DastKhat آموزش می‌دهد. مدل از صفر آموزش می‌بیند؛ وزن آماده یا دادهٔ خام در مخزن قرار نمی‌گیرد.

## داده، جداسازی و انتساب

- منبع: `MrFarahmand/DastKhat`، کارت Hugging Face مجوز `CC-BY-4.0` را اعلام می‌کند. مخزن GitHub همین پروژه مجوز MIT دارد؛ این دو را یکی فرض نمی‌کنیم و برای داده/مدلِ آموزش‌دیده انتساب CC BY 4.0 را نگه می‌داریم.
- انتساب: DastKhat، AmirReza Farahmand — [مخزن](https://github.com/AmirRezaFarahmand/DastKhat) و [کارت داده](https://huggingface.co/datasets/MrFarahmand/DastKhat).
- جداسازی داخلی با `participant_id` است: نویسنده‌های train و validation مشترک نیستند. این یک holdout داخلی است، نه benchmark رسمی.
- benchmark چاپی/دست‌نویس فقط برای ارزیابی بیرونیِ همین checkpoint استفاده می‌شود؛ به آموزش، واژگان یا انتخاب checkpoint وارد نمی‌شود. تصاویر و برچسب‌های خام فقط موقت روی runner هستند و منتشر یا commit نمی‌شوند.

## فایل‌های خروجی پس از آموزش موفق

- `dastkhat_crnn.pt`: وزن‌ها، پیکربندی و واژگان مدل.
- `vocab.json`: نگاشت نویسه‌ها و ترتیب RTL.
- `training-metrics.json` و `summary.md`: revision منبع، اندازهٔ splitها، شمار نویسندگان، CER/WER روی نویسندگان نگه‌داشته‌شده و تنظیمات آموزش؛ این baseline داخلی است و ادعای دقت محصول نیست.
- `benchmark-evaluation.json`: نتیجهٔ ارزیابی بیرونیِ فقط‌خواندنی؛ پس از تکمیل، CER/WER تجمیعی گروه‌های `handwriting` و `printed` را ثبت می‌کند. این benchmark وارد آموزش، واژگان یا انتخاب checkpoint نمی‌شود و تصویرها، برچسب‌ها یا پیش‌بینی‌های نمونه‌ای در Git یا artifact منتشر نمی‌شوند. اگر دریافت یا اجرا شکست بخورد، فقط وضعیت ناموفق و گزارش metadata ثبت می‌شود؛ گروه‌ها عمداً `skipped` نمی‌مانند.

## اجرای تشخیص یک تصویر خطی

در محیط Python با PyTorch CPU و Pillow:

```sh
python -m pip install -r tools/ocr/requirements-train.txt
python -m pip install torch
python tools/ocr/recognize_line.py --image /path/to/line.png
```

این مدل فقط برای تصویرِ یک خط دست‌نویس طراحی شده است؛ برش سطر، صفحه‌بندی و اصلاح متن را انجام نمی‌دهد. نتیجهٔ اولیه است و نباید بی‌بررسی انسانی به‌عنوان نمره یا رونوشت قطعی استفاده شود. اگر CER روی نویسندگان جداگانه بالا باشد، مدل هنوز baseline پژوهشی است و باید پیش از ادغام در برنامه بهبود و ارزیابی شود.
