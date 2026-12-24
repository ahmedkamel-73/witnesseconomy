# API — 9.9.1

كل المسارات بترجع JSON. المصادقة: `Authorization: Bearer <session token>`.

## الصحة و الاقتصاد
- `GET /api/health`
- `GET /api/economy/supply` — المتداول، المصدر، المحروق، الضمان، السقف.

## الحساب
- `POST /api/auth/register` {username,email,password}
- `POST /api/auth/verify-email` {userId,otp}
- `POST /api/auth/resend-otp` {userId}
- `POST /api/auth/login` {username|email,password} → {token,user}
- `POST /api/auth/logout`
- `POST /api/auth/verify-session` (أو `/verifySession`)
- `POST /api/auth/forgot-password` {email}
- `POST /api/auth/reset-password` {email,code,password}
- `GET  /api/auth/me`

## الرصيد
- `GET /api/balance` → {balance, available, in_escrow, tokens, kyc_level}
- `GET /api/balance/ledger` — آخر 50 حركة
- `GET /api/balance/burns` — المحروق و نسبة التضخم العكسي

## المكافأة اليومية
- `POST /api/economy/daily-reward/start`
- `POST /api/economy/daily-reward` {adProof}

## الستاكينج
- `GET  /api/staking/info`
- `GET  /api/staking/mine`
- `POST /api/staking/stake` {amount,period}
- `POST /api/staking/unstake` {stakeId}

## KYC
- `POST /api/kyc/level1/start` {phone}
- `POST /api/kyc/level1/verify` {code}
- `POST /api/kyc/level2/upload` (multipart: type, file)
- `GET  /api/kyc/level2?userId=`
- `GET  /api/kyc/status`
- `POST /api/kyc/decrypt` {userId,fileName} — أدمن + 2FA

## P2P
- `GET  /api/p2p/offers?side=sell|buy`
- `POST /api/p2p/offers/create` {side,amount,price,payment_method,idempotencyKey}
- `POST /api/p2p/offers/cancel` {offerId}
- `POST /api/p2p/orders/create` {offerId,amount,idempotencyKey}
- `POST /api/p2p/orders/confirm-payment` {orderId}
- `POST /api/p2p/orders/release` {orderId}
- `POST /api/p2p/orders/cancel` {orderId}
- `GET  /api/p2p/orders/mine`
- `GET  /api/p2p/orders/get?id=`

## النزاعات
- `POST /api/disputes/create` {orderId,reason,description}
- `GET  /api/disputes/mine`
- `GET  /api/disputes/open` — للشهود
- `POST /api/disputes/vote` {disputeId,vote}
- `POST /api/disputes/message` {disputeId,body} — الأطراف و الشهود و الأدمن
- `GET  /api/disputes/detail?id=` — النزاع + الأصوات + الردود + صلاحياتك

## التوكنات
- `GET  /api/tokens/list`
- `GET  /api/tokens/mine`
- `POST /api/tokens/create` {name,symbol,total_supply,description}
- `POST /api/tokens/transfer` {tokenId,to,amount}

## الأدمن (2FA إجباري)
- `POST /api/admin/2fa/setup` · `POST /api/admin/2fa/verify`
- `GET  /api/admin/stats` · `GET /api/admin/ledger/check`
- `GET  /api/admin/users` · `POST /api/admin/users/promote`
- `GET  /api/admin/kyc/pending` · `POST /api/admin/kyc/approve`
- `GET  /api/admin/dev-pool` · `POST /api/admin/dev-pool/fund` · `POST /api/admin/dev-pool/withdraw`
- `GET  /api/admin/disputes/list` · `POST /api/admin/disputes/resolve`
- `GET  /api/admin/ad-networks` · `POST /api/admin/ad-networks/activate`
- `GET  /api/admin/audit-logs` · `GET /api/admin/backup`
- `GET  /api/admin/errors` — أخطاء السيرفر المسجلة

## أخرى
- `GET /api/notifications` · `GET /api/transactions`
- `POST /api/telegram/verify` {initData}
  - مع `Authorization`: يربط حساب تليجرام بالحساب الحالي (409 لو مربوط بحساب تاني)
  - من غير `Authorization`: يفتح جلسة للحساب المربوط بتليجرام (404 لو مفيش ربط، 403 للأدمن)
