# نصب روی Plesk با Node 17 — بستهٔ آماده، بدون build

## چرا کار می‌کند (و چه چیزی واقعاً تست شد)

| چیزی که تست شد | نتیجه |
|---|---|
| `npm run prepare:plesk` روی هاست با Node 22 دستی | ✅ ۶ ثانیه، بدون کامپایل، بدون دانلود |
| همان دستور، سرور آماده را بالا آورد | ✅ `/login` → ۲۰۰، `/api/auth/login` با admin → ۲۰۰ |
| نیاز باینری‌های داخل بسته | `sharp` → **GLIBC_2.17** · `canvas` → GLIBC_2.8 |
| آرشیو آمادهٔ تحویل | `nomreh-prepared.zip` — ۱۰۴٬۳۱۰٬۱۰۸ بایت · `sha256 999ef9e5…` |

## قدم‌ها روی Plesk

1. زیردامنه بسازید، SSL رایگان + Force HTTPS، نوع اپ **Node.js**، startup file: **`server.js`**
2. آرشیو آماده را در ریشهٔ زیردامنه Upload و Extract کنید
3. `.env.local` بسازید (از `.env.example` کپی کنید) — حداقل این‌ها:

```
NOMREH_DATA_DIR=/var/www/vhosts/<domain>/nomreh-data
NOMREH_SECRET_KEY=<openssl rand -base64 48>
NOMREH_ADMIN_USERNAME=admin
NOMREH_ADMIN_PASSWORD=<رمز شما>
NOMREH_TEACHER_USERNAME=teacher
NOMREH_TEACHER_PASSWORD=<رمز شما>
NOMREH_KNOWLEDGE_USERNAME=knowledge
NOMREH_KNOWLEDGE_PASSWORD=<رمز شما>
PORT=3000
```

4. از دکمهٔ Run script در Plesk:

```
npm run prepare:plesk
npm run start:plesk
```

5. `npm run diagnose` و بعد مرورگر.

## اگر شکست خورد، پیام خودش می‌گوید چه چیزی

- **`The prebuilt server could not load on this host (it needs glibc GLIBC_2.17)`** → هاست قدیمی‌تر است؛
  `npm run build:plesk` را بزنید (روی همان هاست کامپایل می‌کند).
- **`This bundle has no prebuilt server`** → آرشیو اشتباه است؛ آرشیوی را بگذارید که با
  `NOMREH_DEPLOY_PREPARED=1` ساخته شده.
- **`Nomreh's domain-local Node 22 runtime is not ready`** → `prepare:plesk` اجرا نشده یا `.env.local` ندارید.

## نکته‌ها

- Node 22 لازم **نیست** روی هاست نصب شود؛ آرشیوش داخل بسته است و در `NOMREH_DATA_DIR/runtime` باز می‌شود.
- `NOMREH_DATA_DIR` را بیرون ریشهٔ برنامه بگذارید تا آپلود بعدی پاکش نکند.
- `NOMREH_SECRET_KEY` را بعد از اولین اجرا عوض نکنید (کلید API ذخیره‌شده با آن رمز می‌شود).
