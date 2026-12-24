import { encryptFile, ivToBase64, base64ToIv, decryptFile } from '../utils/encryption';
import { verifySession, isSuperAdmin } from '../middleware/security';
import { postTx, round6 } from '../utils/ledger';
import { encryptString, decryptString, blindIndex, isEncrypted, maskSecret } from '../utils/secrets';

const SIGNUP_REWARD = 10;
const PHONE_RE = /^\+?[0-9]{8,15}$/;
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'application/pdf', 'video/mp4', 'video/webm'];

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
function otp() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return (100000 + (a[0] % 900000)).toString();
}

export async function handleKYC(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);

  if (url.pathname.endsWith('/level1/start') && request.method === 'POST') {
    try {
      if (!session) return json({ error: 'Auth required' }, 401);
      const { phone } = await request.json() as any;
      const p = String(phone || '').replace(/[\s-]/g, '');
      if (!PHONE_RE.test(p)) return json({ error: 'Enter a valid phone number, digits only with optional +' }, 400);

      const verifiedEmail = await env.DB.prepare('SELECT verified FROM email_verifications WHERE user_id=? AND verified=1 LIMIT 1').bind(session.id).first();
      if (!verifiedEmail) return json({ error: 'Verify your email first' }, 400);

      // The phone is stored encrypted, so uniqueness is enforced on a blind index.
      const hmac = await blindIndex(p, env);
      const used = await env.DB.prepare('SELECT user_id FROM kyc_level1 WHERE phone_hmac=? AND user_id<>?').bind(hmac, session.id).first();
      if (used) return json({ error: 'This phone number is already used by another account' }, 409);

      const code = otp();
      await env.EMAIL_OTP_KV.put(`phoneotp:${session.id}`, JSON.stringify({ code, phone: p, attempts: 0, createdAt: Date.now() }), { expirationTtl: 600 });

      let delivered = false;
      if (env.SMS_WEBHOOK_URL) {
        try {
          const r = await fetch(env.SMS_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(env.SMS_WEBHOOK_TOKEN ? { Authorization: `Bearer ${env.SMS_WEBHOOK_TOKEN}` } : {}) },
            body: JSON.stringify({ to: p, message: `Witness Economy code: ${code}` }),
          });
          delivered = r.ok;
        } catch (e) { console.error('sms webhook', e); }
      }
      if (!delivered) console.log(`[SMS DEV] code for ${p}: ${code}`);
      return json({ success: true, sent: true, smsConfigured: !!env.SMS_WEBHOOK_URL });
    } catch {
      return json({ error: 'Could not start phone verification' }, 500);
    }
  }

  if (url.pathname.endsWith('/level1/verify') && request.method === 'POST') {
    try {
      if (!session) return json({ error: 'Auth required' }, 401);
      const { code } = await request.json() as any;
      if (!code) return json({ error: 'code required' }, 400);
      const key = `phoneotp:${session.id}`;
      const stored = await env.EMAIL_OTP_KV.get(key, { type: 'json' }) as any;
      if (!stored) return json({ error: 'Code expired, request a new one' }, 400);
      if (stored.attempts >= 5) { await env.EMAIL_OTP_KV.delete(key); return json({ error: 'Too many attempts' }, 429); }
      if (String(stored.code) !== String(code)) {
        stored.attempts += 1;
        await env.EMAIL_OTP_KV.put(key, JSON.stringify(stored), { expirationTtl: 600 });
        return json({ error: 'Invalid code' }, 400);
      }
      await env.EMAIL_OTP_KV.delete(key);

      const existing = await env.DB.prepare('SELECT * FROM kyc_level1 WHERE user_id=?').bind(session.id).first() as any;
      if (existing?.verified && existing?.reward_claimed) return json({ success: true, level: 1, alreadyVerified: true });

      const encPhone = await encryptString(stored.phone, env);
      const phoneHmac = await blindIndex(stored.phone, env);
      await env.DB.prepare(
        'INSERT INTO kyc_level1 (user_id, phone, phone_hmac, verified, reward_claimed, verified_at) VALUES (?,?,?,1,1,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET phone=excluded.phone, phone_hmac=excluded.phone_hmac, verified=1, verified_at=CURRENT_TIMESTAMP'
      ).bind(session.id, encPhone, phoneHmac).run();
      await env.DB.prepare('UPDATE users SET kyc_level = MAX(kyc_level, 1) WHERE id=?').bind(session.id).run();

      // The signup reward is no longer paid here: it comes in 2 MSC steps with real activity.
      const reward = 0;
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(session.id, 'kyc_level1_verified', JSON.stringify({ reward })).run();
      const u = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(session.id).first() as any;
      return json({ success: true, level: 1, reward, balance: round6(u?.balance || 0) });
    } catch (e: any) {
      console.error('kyc1 verify', e);
      return json({ error: 'Verification failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/level2/upload') && request.method === 'POST') {
    try {
      if (!session) return json({ error: 'Auth required' }, 401);
      if (!env.ENCRYPTION_KEY) return json({ error: 'Server is not configured for KYC uploads (ENCRYPTION_KEY missing)' }, 503);
      const fd = await request.formData();
      const type = String(fd.get('type') || '');
      const file = fd.get('file') as unknown as File;
      if (!type || !file) return json({ error: 'Missing file or type' }, 400);
      if (!['front', 'back', 'video', 'document_front', 'document_back', 'video_url'].includes(type)) return json({ error: 'Invalid type' }, 400);
      if (file.size > 5 * 1024 * 1024) return json({ error: 'File too large (max 5MB)' }, 400);
      if (!ALLOWED_MIME.includes(file.type)) return json({ error: 'Invalid file type' }, 400);

      const l1 = await env.DB.prepare('SELECT verified FROM kyc_level1 WHERE user_id=? AND verified=1').bind(session.id).first();
      if (!l1) return json({ error: 'Complete Level 1 (phone) first' }, 400);

      const ab = await file.arrayBuffer();
      const { iv, encrypted } = await encryptFile(ab, env);
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
      const fn = `kyc/${session.id}/${Date.now()}_${safeName}`;
      await env.KYC_BUCKET.put(fn, encrypted, { customMetadata: { originalType: file.type, iv: ivToBase64(iv), userId: String(session.id) } });

      const idNumber = String(fd.get('idNumber') || '').replace(/[^0-9]/g, '').slice(0, 20);
      const fullName = String(fd.get('fullName') || '').trim().slice(0, 120);
      if (idNumber) {
        await env.DB.prepare(
          'INSERT INTO kyc_level2 (user_id, id_number, full_name, status) VALUES (?,?,?,COALESCE((SELECT status FROM kyc_level2 WHERE user_id=?),\'pending\')) ON CONFLICT(user_id) DO UPDATE SET id_number=excluded.id_number, full_name=excluded.full_name, updated_at=CURRENT_TIMESTAMP'
        ).bind(session.id, await encryptString(idNumber, env), fullName ? await encryptString(fullName, env) : null, session.id).run();
      }
      const column = type === 'front' || type === 'document_front' ? 'document_front'
        : type === 'back' || type === 'document_back' ? 'document_back'
        : 'video_url';
      await env.DB.prepare(
        `INSERT INTO kyc_level2 (user_id, ${column}) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET ${column}=excluded.${column}, updated_at=CURRENT_TIMESTAMP, attempt_count=COALESCE(kyc_level2.attempt_count,0)+1`
      ).bind(session.id, fn).run();
      await env.DB.prepare('INSERT OR REPLACE INTO kyc_files (user_id,file_name,iv,created_at) VALUES (?,?,?,CURRENT_TIMESTAMP)')
        .bind(session.id, fn, ivToBase64(iv)).run();
      // Witnesses judge identity; tell them there is something to review.
      const { notifyWitnesses } = await import('./push');
      const pendingKycRow = (await env.DB.prepare("SELECT COUNT(*) AS c FROM kyc_level2 WHERE status='pending'").first()) as any;
      const pendingKyc = Number(pendingKycRow?.c || 0);
      await notifyWitnesses(env, {
        title: 'توثيق جديد بانتظار شهود',
        body: pendingKyc > 1 ? `${pendingKyc} توثيقات بانتظار شهادتك` : 'مستند هوية بانتظار 3 شهادات للمراجعة',
        url: '/witness-desk',
      }, [session.id]);
      return json({ success: true, fileName: fn });
    } catch (e: any) {
      console.error('kyc upload', e);
      return json({ error: 'Upload failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/level2') && request.method === 'GET') {
    if (!session) return json({ error: 'Auth required' }, 401);
    const userId = Number(url.searchParams.get('userId') || session.id);
    if (userId !== session.id && !isSuperAdmin(session)) return json({ error: 'Forbidden' }, 403);
    const kyc = await env.DB.prepare('SELECT user_id, verified, attempt_count, status, updated_at FROM kyc_level2 WHERE user_id=?').bind(userId).first();
    if (!kyc) return json({ kyc: null, status: 'not_submitted' });
    return json({ kyc });
  }

  if (url.pathname.endsWith('/status') && request.method === 'GET') {
    if (!session) return json({ error: 'Auth required' }, 401);
    const l1 = await env.DB.prepare('SELECT phone, verified, verified_at FROM kyc_level1 WHERE user_id=?').bind(session.id).first() as any;
    const l2 = await env.DB.prepare('SELECT status, verified, attempt_count, updated_at FROM kyc_level2 WHERE user_id=?').bind(session.id).first() as any;
    const u = await env.DB.prepare('SELECT kyc_level FROM users WHERE id=?').bind(session.id).first() as any;
    return json({
      level: u?.kyc_level || 0,
      level1: l1 ? { phone: maskSecret(isEncrypted(l1.phone) ? await decryptString(l1.phone, env) : String(l1.phone)), verified: !!l1.verified, verified_at: l1.verified_at } : null,
      level2: l2 || null,
    });
  }

  if (url.pathname.endsWith('/decrypt') && request.method === 'POST') {
    try {
      if (!session || !isSuperAdmin(session)) return json({ error: 'Forbidden' }, 403);
      if (!session.totp_verified) return json({ error: '2FA required for admin actions' }, 403);
      const { userId, fileName } = await request.json() as any;
      const fm = await env.DB.prepare('SELECT * FROM kyc_files WHERE user_id=? AND file_name=?').bind(userId, fileName).first();
      if (!fm) return json({ error: 'File not found' }, 404);
      const obj = await env.KYC_BUCKET.get(fileName) as any;
      if (!obj) return json({ error: 'File not in R2' }, 404);
      const ivB64 = obj.customMetadata?.iv;
      if (!ivB64) return json({ error: 'Not encrypted' }, 400);
      const dec = await decryptFile(await obj.arrayBuffer(), base64ToIv(ivB64), env);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
        .bind(session.id, 'kyc_decrypt', JSON.stringify({ targetUser: userId, fileName }), 'critical').run();
      return new Response(dec, { headers: { 'Content-Type': obj.customMetadata?.originalType || 'application/octet-stream' } });
    } catch {
      return json({ error: 'Decrypt failed' }, 500);
    }
  }

  return json({ error: 'KYC route not found' }, 404);
}
