# Witness Economy — MSC

> **قاعدة النصوص إلزامية.** كل نص يراه المستخدم بالفصحى، دون عامية مصرية، وكل الأرقام بالأرقام اللاتينية 0-9 دون أرقام هندية (٠-٩). أمر `npm run build` يشغّل `scripts/check-copy.mjs`، فأي كلمة عامية أو رقم هندي يمنع النشر. تُسجَّل الاستثناءات المشروعة صراحةً في `scripts/copy-allowlist.json` مع سبب لكل استثناء، ولا يوجد تجاهل صامت. ولفحص ما يراه المستخدم فعلًا بعد النشر: `npm run check:copy:live`.


نظام محلي للتبادل بين الأشخاص بشهود، على Cloudflare Workers + D1، بواجهة عربية RTL.

النسخة: 9.9.1

## التشغيل محليًا

```bash
npm ci --include=dev
npm run build                  # typecheck (tsc --noEmit)
npm test                       # اختبارات الوحدة
npm run test:integration       # 113 اختبار على workerd (D1+KV+R2+DO)
npm run test:e2e               # متصفح حقيقي (Chrome) للمستخدم و الأدمن
npx wrangler d1 execute witness-economy-db --local --file=src/db/schema.sql
npx wrangler dev --local       # http://localhost:8787
```

البيئة المحلية بتعمل D1 و KV و R2 و Durable Object محليين، مش محتاجة حساب Cloudflare.

## الهيكل

```
src/index.ts            راوتر Hono + rate limit + scheduled (cron) + تسجيل الأخطاء
src/routes/             auth, balance, daily, staking, p2p, tokens, kyc, disputes, admin, notifications, telegram
src/utils/ledger.ts     القيد المزدوج: كل حركة MSC ليها طرفين
src/utils/totp.ts       2FA للأدمن (RFC 6238)
src/utils/session.ts    إنشاء الجلسات (تسجيل دخول عادي أو تليجرام)
src/utils/errors.ts     تسجيل الأخطاء في قاعدة البيانات (بدل أي خدمة خارجية)
src/middleware/         جلسات، PBKDF2، Turnstile
src/db/schema.sql       كل الجداول (26 جدول)
frontend/               22 صفحة + js لكل صفحة + core مشترك في js/app.js
tests/                  اختبارات الوحدة + harness التكامل + e2e بالمتصفح
migrations/             ترقية قاعدة موجودة (0002_9.9.1.sql)
```

## قاعدة الفلوس

كل حركة MSC بتتكتب في `transactions` (رأس) و `ledger_entries` (أطراف)، ومجموع الأطراف لازم يساوي صفر. الحسابات المقابلة في `system_accounts`:

- `mint` — مصدر العملة الجديدة (سالب دايمًا).
- `burn` — العملة المحروقة.
- `escrow` — الضمان بتاع P2P.
- `stake_pool` — MSC المربوط في الستاكينج.
- `dev_pool` — رصيد التطوير.

يعني مفيش تحويل بيخلق فلوس: التحويل بين مستخدمين طرفين مجموعهم صفر. الإصدار بيتم بس من المسارات اللي ليها سياسة (مكافأة يومية 1، KYC 5، فايدة ستاكينج)، و كلها مسجلة كـ`mint` و محدودة بسقف 300 مليون.

## الأدمن

- أول حساب بيبقى أدمن بس لو `BOOTSTRAP_ADMIN = "true"` في `wrangler.toml`. سيبها `"false"` في أي نشر عام.
- كل مسارات `/api/admin/*` بتحتاج جلسة أدمن **و** 2FA متأكد. أول دخول بيطلب إعداد Authenticator.
- الديف بول بيتغذى من `mint` بس بقرار صريح (`/api/admin/dev-pool/fund`).

## تليجرام

- داخل تليجرام: الضغط على «دخول بتليجرام» في صفحة حسابي بيفتح جلسة زي أي تسجيل دخول.
- من المتصفح: الربط بيتم من نفس الصفحة بعد تسجيل الدخول.
- تليجرام واحد مينفعش يتربط بحسابين، و حساب الأدمن مينفعش يدخل بتليجرام.

## الأخطاء

كل خطأ 5xx بيتكتب في `error_logs` (المسار، الرسالة، الوقت) و بيظهر للأدمن في `/api/admin/errors`، و بيتشال بعد 90 يوم.

## KYC

- Level 1: رقم موبايل + كود OTP. لو `SMS_WEBHOOK_URL` متظبط بيتبعت، غير كده الكود بيتطبع في اللوج (وضع تطوير). المكافأة 5 MSC مرة واحدة لكل رقم، و الرقم مينفعش يتكرر على حسابين.
- Level 2: مستندات مشفرة AES-GCM في R2، و قراءتها للأدمن فقط و بتتسجل في الـaudit.

## P2P

- عرض البيع بيحجز الـMSC من رصيد صاحبه في `escrow` وقت الإنشاء، فمينفعش نفس الرصيد يبقى ورا عرضين.
- عرض الشراء: اللي بياخده هو اللي بيحجز الـMSC.
- التحرير للبائع، التأكيد للمشتري، و الإلغاء بيرجع الضمان. النزاعات بتمسك الضمان لحد ما الأدمن يحلها.
