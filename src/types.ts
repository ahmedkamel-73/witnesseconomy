export type UserRole = 'user' | 'witness' | 'superadmin';

export interface Env {
  DB: D1Database;
  SESSION_KV: KVNamespace;
  RATE_LIMIT_KV: KVNamespace;
  DAILY_REWARD_KV: KVNamespace;
  EMAIL_OTP_KV: KVNamespace;
  R2: R2Bucket;
  KYC_BUCKET: R2Bucket;
  P2POrderRoom: DurableObjectNamespace;
  ASSETS: Fetcher;

  ENV?: string;
  BOOTSTRAP_ADMIN?: string;
  TOKEN_FEE?: string;
  TOKEN_MAX_PER_USER?: string;
  TOKEN_COOLDOWN_DAYS?: string;
  TOKEN_MIN_STAKE?: string;

  JWT_SECRET?: string;
  ENCRYPTION_KEY?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_ENABLED?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  TELEGRAM_BOT_TOKEN?: string;
  SENTRY_DSN?: string;
  SMS_WEBHOOK_URL?: string;
  SMS_WEBHOOK_TOKEN?: string;
}
