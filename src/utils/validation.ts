// MSC RULES - خاصة بالبلوكتشين وعملة MSC فقط
// التوكنات ملهاش علاقة بالموضوع - المستخدم حر
export const MSC_MAX_TOTAL_SUPPLY = 300_000_000;
export const MSC_MAX_WALLET = 300_000;
export const MIN_TOKEN_SUPPLY = 1;
export function isValidEmail(e:string){return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);}
export function sanitizeUsername(u:string){return u.replace(/[^a-zA-Z0-9_]/g,'').slice(0,20);}
export const ALLOWED_KYC_COLUMNS=['id_number','full_name','dob','address','document_type','document_url','verified','attempt_count','status','document_front','document_back','video_url'];
export function isAllowedKYCColumn(c:string){return ALLOWED_KYC_COLUMNS.includes(c);}
export function isAdminExempt(role:string, is_superadmin?:number){return role==='superadmin'||is_superadmin===1;}
