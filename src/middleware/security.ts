export async function generateSalt(){const a=new Uint8Array(16);crypto.getRandomValues(a);return Array.from(a).map(b=>b.toString(16).padStart(2,'0')).join('');}
export async function hashPassword(p:string,s?:string){const salt=s||await generateSalt();const enc=new TextEncoder();const km=await crypto.subtle.importKey('raw',enc.encode(p),{name:'PBKDF2'},false,['deriveBits']);const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt:enc.encode(salt),iterations:100000,hash:'SHA-256'},km,256);const h=Array.from(new Uint8Array(bits)).map(b=>b.toString(16).padStart(2,'0')).join('');return{hash:h,salt};}
export async function verifyPassword(p:string,h:string,s:string){const {hash:hh}=await hashPassword(p,s);if(hh.length!==h.length)return false;let d=0;for(let i=0;i<hh.length;i++)d|=hh.charCodeAt(i)^h.charCodeAt(i);return d===0;}
export async function verifyTurnstile(t:string,sec:string,ip?:string){if(!sec||!t)return false;try{const fd=new FormData();fd.append('secret',sec);fd.append('response',t);if(ip)fd.append('remoteip',ip);const r=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:fd});const d=await r.json()as any;return d.success===true;}catch{return false;}}
export async function verifySession(token:string,env:any){
  if(!token)return null;
  if(token.includes('?')||token.includes('&')||token.length<20)return null;
  try{
    const d=await env.SESSION_KV.get(token,{type:'json'})as any;
    if(!d){
      // Sessions created while the KV write path was failing live in D1.
      try{
        const row=await env.DB.prepare('SELECT data, expires_at FROM sessions WHERE token=?').bind(token).first() as any;
        if(!row)return null;
        if(new Date(row.expires_at)<new Date())return null;
        return JSON.parse(row.data);
      }catch{return null;}
    }
    if(d.expires_at&&new Date(d.expires_at)<new Date()){await env.SESSION_KV.delete(token);return null;}
    // A suspended account loses its sessions too. If the column or the read is
    // unavailable the session still works, so a schema lag cannot lock everyone out.
    try{
      const u=await env.DB.prepare('SELECT COALESCE(is_active,1) AS active FROM users WHERE id=?').bind(d.id).first() as any;
      if(u&&Number(u.active)===0)return null;
    }catch{}
    return d;
  }catch{return null;}
}
export function getClientIP(request:Request,env:any){return request.headers.get('CF-Connecting-IP')||'unknown';}

export function isSuperAdmin(s:any){return !!s && (s.role==='superadmin' || s.is_superadmin===1);}
