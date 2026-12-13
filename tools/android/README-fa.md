# نسخهٔ اندروید (APK)

این APK **خودِ برنامه نیست**؛ پوستهٔ نازکی است که برنامه را از سرور خودتان باز می‌کند. دلیلش ساده است: نمره یک سرور است (Node، SQLite، رندر PDF با کتابخانهٔ بومی). در یک WebView نمی‌شود همان را اجرا کرد، و اگر کد را داخل APK کپی کنیم، دو نسخه از یک برنامه داریم که از فردای همان روز با هم فرق می‌کنند.

پس APK فقط یک صفحه دارد — «نشانی سرور» — که یک بار پرسیده و ذخیره می‌شود؛ از آن به بعد مستقیم `/login` سرور شما باز می‌شود.

| موضوع | جای درست |
| --- | --- |
| صفحهٔ «نشانی سرور» | `mobile/src/index.html` |
| تست همان صفحه (همان که در APK می‌رود) | `npm run mobile:web && npx cap sync android && node tools/android/prove-page.cjs --from android/app/src/main/assets/public/index.html` |
| آیکن و اسپلش | `node tools/android/icon.cjs` (از نشان خودِ محصول، نه تصویر آماده) |
| مجوزها و شبکه | `android/app/src/main/AndroidManifest.xml` و `android/app/src/main/res/xml/network_security_config.xml` |
| امضا | `-PnomrehStoreFile` … در `android/app/build.gradle`؛ هرگز کلید در گیت نیست |
| ساخت و انتشار | `.github/workflows/android-apk.yml` |

## چرا ساخت روی CI است

این سندباکس JDK و Android SDK ندارد، و ساختن APK بدون `aapt2`/`d8` شدنی نیست. ورک‌فلو `Build the Android app (APK)` روی `ubuntu-latest` با JDK 21 و SDK رسمی این کار را می‌کند و پیش از انتشار سه چیز را ثابت می‌کند: `assets/public/index.html` داخل آرشیو هست، `aapt2 dump badging` بسته/نسخه/اکتیویتی/مجوز را درست می‌خواند، و `apksigner verify` امضا را تأیید می‌کند. اگر هر کدام رد شود، انتشار انجام نمی‌شود.

## امضا

اگر `ANDROID_KEYSTORE_BASE64` و `ANDROID_KEYSTORE_PASSWORD` (و اختیاری `ANDROID_KEY_ALIAS`) در Secrets باشند، از همان کلید استفاده می‌شود و نسخهٔ جدید روی نسخهٔ قبلی نصب می‌شود. اگر نباشند، برای همان بیلد یک کلید خودامضا ساخته می‌شود؛ APK نصب می‌شود («نصب از منابع ناشناس») ولی برای به‌روزرسانی نسخه‌های بعدی، همان کلید لازم است — پس برای انتشار واقعی، یک بار کلید بسازید و در Secrets بگذارید:

```sh
keytool -genkeypair -v -keystore release.jks -alias nomreh -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 release.jks   # همین را در ANDROID_KEYSTORE_BASE64 بگذارید
```

## روی گوشی چه اتفاقی می‌افتد

1. نصب و باز کردن؛ یک صفحه با فیلد نشانی.
2. نشانی سرور مدرسه (مثل `https://nomreh.example.com` یا `192.168.1.20:3000`). برنامه `/health` را می‌پرسد و فقط وقتی جواب درست آمد ذخیره می‌کند.
3. از آن به بعد، هر بار باز کردن مستقیم به فرم ورود همان سرور می‌رود.
4. برای تغییر نشانی: هفت بار روی نشان بالای همان صفحه ضربه بزنید.
