export interface EmailEnv {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  ENVIRONMENT?: string;
}

export async function sendEmailOTP(email: string, otp: string, env: EmailEnv): Promise<{ success: boolean; mode: 'resend'|'debug'; error?: string }> {
  // Production: Use Resend if key exists (set via wrangler secret put RESEND_API_KEY)
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM || "Witness Economy <noreply@witness-economy.com>",
          to: [email],
          subject: `Your Witness Economy Verification Code: ${otp}`,
          html: `
            <div style="font-family: Arial; max-width: 600px; margin: auto; background: #0a0a0a; color: #facc15; padding: 32px; border-radius: 12px; border: 1px solid #facc15;">
              <h1 style="text-align:center; color:#facc15;">W ECONOMY</h1>
              <p style="color:#e5e7eb;">Your verification code is:</p>
              <h2 style="text-align:center; font-size: 36px; letter-spacing: 8px; background:#1f1f1f; padding:16px; border-radius:8px; color:#fff;">${otp}</h2>
              <p style="color:#9ca3af; font-size:12px;">Valid for 15 minutes. If you didn't request this, ignore it.</p>
              <p style="color:#52525b; font-size:11px;">This email was sent via Cloudflare Secrets - RESEND_API_KEY is stored encrypted.</p>
            </div>
          `
        })
      });
      if (!res.ok) {
        const err = await res.text();
        console.error("Resend failed:", err);
        // Fallback to debug mode so registration doesn't break
        return { success: true, mode: 'debug', error: err };
      }
      return { success: true, mode: 'resend' };
    } catch (e:any) {
      console.error("Resend exception", e);
      return { success: true, mode: 'debug', error: e.message };
    }
  }
  // Dev / No key: return debug mode - OTP visible in API response and logs only
  console.log(`[EMAIL DEBUG] OTP for ${email}: ${otp} - Set RESEND_API_KEY via wrangler secret put to enable real emails`);
  return { success: true, mode: 'debug' };
}