
import { z } from 'zod';
export const tokenSchema = z.object({ symbol: z.string().regex(/^[A-Z0-9]{2,10}$/) });
export const MAX_TOTAL_SUPPLY = 300_000_000; // 300 مليون total supply
export const MAX_WALLET_BALANCE = 300_000; // 300 ألف حد أقصى للمحفظة الواحدة
export const MIN_TOKEN_SUPPLY = 30;
export function isValidEmail(e:string){return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);}
export function sanitizeUsername(u:string){return u.replace(/[^a-zA-Z0-9_]/g,'').slice(0,20);}
export const ALLOWED_KYC_COLUMNS=['id_number','full_name','dob','address','document_type','document_url','verified','attempt_count','status','document_front','document_back','video_url'];
export function isAllowedKYCColumn(c:string){return ALLOWED_KYC_COLUMNS.includes(c);}
export function isValidTotalSupply(supply:number): boolean { return supply >= MIN_TOKEN_SUPPLY && supply <= MAX_TOTAL_SUPPLY; }
export function exceedsWalletLimit(balance:number): boolean { return balance > MAX_WALLET_BALANCE; }
