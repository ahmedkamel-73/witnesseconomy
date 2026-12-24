# النشر على Cloudflare Workers Builds — Witness Economy 9.9.1

الترتيب مهم: الموارد الأول، بعدها الـschema، بعدها الأسرار، و أخيرًا الربط بالريبو و أول بناء.

## 0. الملفات اللي بتروح الريبو
جذر الريبو `ahmedkamel-73/witnesseconomy` لازم يبقى فيه:

```
src/                 كود الـWorker (TypeScript)
frontend/            22 صفحة + css + js (هي الـassets نفسها، مفيش build ليها)
tests/               unit + harness + e2e
migrations/          ملفات الترقية لقاعدة موجودة
docs/                api.md, security.md
package.json         scripts: build / deploy / test / db:local / db:remote
package-lock.json    مطلوب لـnpm ci
tsconfig.json
wrangler.toml
README.md  DEPLOY.md  SECURITY.md  CHANGELOG.md  .gitignore  .env.example  .dev.vars.example
```

الملفات القديمة (`index.html` في الجذر، `vite.config.js`، `src/App.jsx`، `public/`) بتتشال بالكامل. الحزمة الجديدة مالهاش أي علاقة بـVite.

## 1. إنشاء الموارد (قبل أول بناء)
من لوحة Cloudflare أو بـwrangler:

```bash
npx wrangler d1 create witness-economy-db
npx wrangler kv namespace create SESSION_KV
npx wrangler kv namespace create RATE_LIMIT_KV
npx wrangler kv namespace create DAILY_REWARD_KV
npx wrangler kv namespace create EMAIL_OTP_KV
npx wrangler r2 bucket create witness-economy-r2
npx wrangler r2 bucket create witness-economy-kyc
```

كل أمر بيرجّع id. الـids اللي في `wrangler.toml` هي بتاعة الحزمة القديمة؛ لو أنشأت موارد جديدة، بدّل الأربعة أرقام دي بأرقامك:

| binding | نوعه | مكان الـid في wrangler.toml |
|---|---|---|
| `DB` | D1 | `database_id` |
| `SESSION_KV` | KV | `[[kv_namespaces]]` الأول |
| `RATE_LIMIT_KV` | KV | التاني |
| `DAILY_REWARD_KV` | KV | التالت |
| `EMAIL_OTP_KV` | KV | الرابع |
| `R2` | R2 | `bucket_name` |
| `KYC_BUCKET` | R2 | `bucket_name` |
| `P2POrderRoom` | Durable Object | مش محتاج id، بيتعمل مع أول نشر |
| `ASSETS` | Static assets | `[assets] directory = "./frontend"` |

## 2. تطبيق الـschema (قبل أول نشر)
```bash
npx wrangler d1 execute witness-economy-db --remote --file=src/db/schema.sql
```
بيطبق 45 أمر و بيعمل 27 جدول. لو ظهر أي خطأ، متكملش: المسارات بتقع على الجداول الناقصة.
لو قاعدة البيانات معمولة بـ9.9.0، شغّل `migrations/0002_9.9.1.sql` بدل الـschema الكامل.

## 3. الأسرار (Secrets)
```bash
npx wrangler secret put ENCRYPTION_KEY     # 32 حرف على الأقل، مطلوب لرفع KYC
npx wrangler secret put RESEND_API_KEY     # اختياري: إيميلات التأكيد و استرجاع الباسورد
npx wrangler secret put SMS_WEBHOOK_URL    # اختياري: إرسال كود الموبايل
npx wrangler secret put SMS_WEBHOOK_TOKEN  # اختياري
npx wrangler secret put TELEGRAM_BOT_TOKEN # اختياري: الدخول و الربط بتليجرام
```
`JWT_SECRET` مش مستخدم (الجلسات عشوائية في KV). مفيش أي سر في الملفات.

## 4. ربط الريبو بـWorkers Builds
1. Cloudflare Dashboard → Workers & Pages → Create → Workers → **Connect to Git**.
2. اختار `ahmedkamel-73/witnesseconomy` و الفرع `main`.
3. الإعدادات:
   - **Build command:** `npm ci --include=dev && npm run build`
     (`--include=dev` مهم: الـbuild محتاج `typescript` و `wrangler` من devDependencies. لو الـbuild عندك بيستخدم `NODE_ENV=production`، الأمر ده بيضمن تثبيتهم.)
   - **Deploy command:** `npx wrangler deploy`
   - **Root directory:** `/`
4. أول بناء هيعمل deploy للـWorker + الـassets، و هيسجّل الـDurable Object migration `v1`.

ملاحظة 1: `wrangler.toml` فيه `[build] command = "npm run build"`، فـ`wrangler deploy` نفسه بيعمل typecheck قبل الرفع. لو حابب تفصل، شيل البلوك ده.

ملاحظة 2: `.github/workflows/ci.yml` بيشغل build + unit + integration على كل push، و **مش بينشر**. النشر من Workers Builds بس، عشان مايحصلش نشر مزدوج.

## 5. أول حساب أدمن
1. غيّر `BOOTSTRAP_ADMIN = "true"` في `wrangler.toml` و اعمل commit.
2. سجّل حسابك على الموقع بعد ما البناء يخلص.
3. رجّعها `"false"` و اعمل commit تاني.
4. افتح `/admin-login`، سجّل دخول، ضيف مفتاح الـAuthenticator اللي هيظهرلك، و اكتب الكود.

## 6. التحقق بعد النشر
```bash
curl https://<worker-url>/api/health          # {"status":"ok","version":"9.9.1"}
curl https://<worker-url>/api/economy/supply  # circulating / minted / burned / escrow
```
من المتصفح: 22 صفحة، تسجيل → تأكيد إيميل → دخول → مكافأة يومية → عرض P2P بحسابين.
لو حصل خطأ، `/api/admin/errors` بيعرض آخر أخطاء السيرفر (بعد 2FA).

## 7. النسخ الاحتياطي
- الكرون اليومي بيكتب إحصائيات في R2 تحت `backups/daily/`.
- نسخة كاملة: `npx wrangler d1 export witness-economy-db --remote --output=backup.sql`.

## 8. اللي لسه محتاج قرار قبل الجمهور
- مزوّد SMS لكود الموبايل (من غيره الكود بيتطبع في اللوج).
- مصدر فايدة الستاكينج 12% (حاليًا إصدار من `mint` بسقف 300 مليون).
