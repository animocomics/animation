# دیپلوی بدون هیچ دستور — چیزی که تحویل داده شد

## آنچه ساخته شد

| قطعه | کار |
|---|---|
| `vendor/nomreh-app.tar.gz` (۸۰ مگابایت) | برنامهٔ ساخته‌شده: سرور standalone + `node_modules` خودش + static |
| `scripts/plesk-runtime/…tar.xz` (۳۰ مگابایت) | Node 22 (glibc 2.17) — از قبل در ریپو بود |
| `scripts/plesk-bootstrap.cjs` | startup file: بار اول هر دو را باز می‌کند، بعد سرویس می‌دهد |
| `npm run build:bundle` | همان بسته را می‌سازد؛ اگر build از سورس قدیمی‌تر باشد **قبول نمی‌کند** |

## تست واقعی (روی پوشهٔ خالی، فقط فایل‌های گیت + payload)

```
no .next (correct) · no node_modules (correct)
[..] Unpacking the prebuilt application… The prebuilt application is ready. Nothing was compiled.
[..] Using scripts/plesk-runtime (the repository archive) for the Node 22 runtime…
[..] Node runtime ready.
▲ Next.js 16.4.3  ✓ Ready in 0ms
```

| آزمون | نتیجه |
|---|---|
| `GET /login` | ۲۰۰ |
| `POST /api/auth/login` admin / teacher / knowledge با `123456789` | ۲۰۰ / ۲۰۰ / ۲۰۰ |
| نقش‌ها | admin · teacher · **reviewer** |
| asset از `/_next/static/…` | ۲۰۰ |
| `/` با حساب teacher | ۲۰۰ · `/knowledge` ۲۰۰ · `/admin` ۳۰۷ |
| `/admin` با admin | ۲۰۰ · `/knowledge` ۳۰۷ |
| افزودن نمونهٔ KB با `knowledge` | **۴۰۳** («فقط از حساب معلم») — همان تفکیک نقش |
| تست‌ها | ۳۲۶/۳۲۶ |

## چهار کار شما در Plesk

1. زیردامنه + SSL رایگان + Force HTTPS
2. Git deploy روی شاخهٔ همین گفتگو، Deployment directory = ریشهٔ زیردامنه
3. Node.js → **Application startup file** = `scripts/plesk-bootstrap.cjs`
4. Environment variables: `NOMREH_DATA_DIR` (بیرون از ریشهٔ برنامه) و `NOMREH_SECRET_KEY`
   → بعد Restart. تمام.

اگر `NOMREH_DATA_DIR` را نگذارید، داده کنار برنامه می‌رود و اولین آپلود بعدی پاکش می‌کند.

## حساب‌ها

| نام کاربری | رمز | چه می‌بیند |
|---|---|---|
| `admin` | `123456789` | پنل مدیریت |
| `teacher` | `123456789` | فضای کاری کامل + افزودن نمونهٔ دست‌خط |
| `knowledge` | `123456789` | خواندن پایگاه دانش و صف تصحیح، بدون افزودن نمونه و بدون پنل |

رمزها با `NOMREH_*_PASSWORD` قابل تغییرند؛ حساب موجود هرگز بازنویسی نمی‌شود.
