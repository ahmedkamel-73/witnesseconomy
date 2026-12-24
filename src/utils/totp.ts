// Simple TOTP RFC6238 - Production v9.9.1 - SHA1 30s
function base32ToBytes(base32: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for(const c of base32.toUpperCase().replace(/=+$/,'')){
    const idx = alphabet.indexOf(c);
    if(idx===-1) continue;
    bits += idx.toString(2).padStart(5,'0');
  }
  const bytes = [];
  for(let i=0;i+8<=bits.length;i+=8) bytes.push(parseInt(bits.slice(i,i+8),2));
  return new Uint8Array(bytes);
}

export function generateTOTPSecret(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let secret = "";
  let bits = "";
  for(const b of bytes) bits += b.toString(2).padStart(8,'0');
  for(let i=0;i<bits.length;i+=5){
    const chunk = bits.slice(i,i+5);
    if(chunk.length<5) break;
    secret += alphabet[parseInt(chunk,2)];
  }
  return secret;
}

export async function generateTOTP(secret: string, timeStep = 30, digits = 6, timestamp = Date.now()): Promise<string> {
  const counter = Math.floor(timestamp/1000 / timeStep);
  const counterBytes = new ArrayBuffer(8);
  const view = new DataView(counterBytes);
  view.setUint32(4, counter, false);
  const keyBytes = base32ToBytes(secret);
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = await crypto.subtle.sign('HMAC', cryptoKey, counterBytes);
  const hmacBytes = new Uint8Array(hmac);
  const offset = hmacBytes[hmacBytes.length-1] & 0x0f;
  const code = ((hmacBytes[offset] & 0x7f) << 24) | ((hmacBytes[offset+1] & 0xff) << 16) | ((hmacBytes[offset+2] & 0xff) << 8) | (hmacBytes[offset+3] & 0xff);
  const otp = code % Math.pow(10, digits);
  return otp.toString().padStart(digits,'0');
}

export async function verifyTOTP(secret: string, token: string, window = 1): Promise<boolean> {
  for(let i=-window;i<=window;i++){
    const t = await generateTOTP(secret, 30, 6, Date.now() + i*30000);
    if(t===token) return true;
  }
  return false;
}

export function getOTPAuthURL(secret: string, email: string, issuer="Witness Economy"): string {
  return `otpauth://totp/${issuer}:${email}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}
