// Input validation. Failures throw HttpError(400, BAD_INPUT, field).
import { PublicKey } from "@solana/web3.js";

export class HttpError extends Error {
  status: number; code: string; field?: string;
  constructor(status: number, code: string, msg: string, field?: string) { super(msg); this.status = status; this.code = code; this.field = field; }
}
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function pubkey(v: unknown, field: string, opts: { optional?: boolean } = {}): PublicKey | undefined {
  if (v === undefined || v === null || v === "") {
    if (opts.optional) return undefined;
    throw new HttpError(400, "BAD_INPUT", `${field} is required`, field);
  }
  if (typeof v !== "string" || !B58.test(v)) throw new HttpError(400, "BAD_INPUT", `${field}: not a base58 address`, field);
  let pk: PublicKey;
  try { pk = new PublicKey(v); } catch { throw new HttpError(400, "BAD_INPUT", `${field}: base58 decode failed`, field); }
  if (pk.toBuffer().length !== 32 || pk.toBase58() !== v) throw new HttpError(400, "BAD_INPUT", `${field}: not a canonical 32-byte address`, field);
  return pk;
}
export const req = (v: unknown, field: string) => pubkey(v, field)!;

export function text(v: unknown, field: string, maxBytes: number, opts: { optional?: boolean; min?: number; pattern?: RegExp } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new HttpError(400, "BAD_INPUT", `${field} is required`, field);
  }
  if (typeof v !== "string") throw new HttpError(400, "BAD_INPUT", `${field}: not a string`, field);
  const n = Buffer.byteLength(v, "utf8");
  if (n > maxBytes) throw new HttpError(400, "BAD_INPUT", `${field}: exceeds ${maxBytes} bytes (${n})`, field);
  if (n < (opts.min ?? 0)) throw new HttpError(400, "BAD_INPUT", `${field}: too short`, field);
  if (/[\u0000-\u001f]/.test(v)) throw new HttpError(400, "BAD_INPUT", `${field}: control characters`, field);
  if (opts.pattern && !opts.pattern.test(v)) throw new HttpError(400, "BAD_INPUT", `${field}: invalid format`, field);
  return v;
}
export function u64(v: unknown, field: string, opts: { optional?: boolean; min?: bigint } = {}): bigint | undefined {
  if (v === undefined || v === null || v === "") {
    if (opts.optional) return undefined;
    throw new HttpError(400, "BAD_INPUT", `${field} is required`, field);
  }
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof s !== "string" || !/^\d{1,20}$/.test(s)) throw new HttpError(400, "BAD_INPUT", `${field}: not an integer string`, field);
  const x = BigInt(s);
  if (x > 0xffffffffffffffffn) throw new HttpError(400, "BAD_INPUT", `${field}: exceeds u64`, field);
  if (opts.min !== undefined && x < opts.min) throw new HttpError(400, "BAD_INPUT", `${field}: below ${opts.min}`, field);
  return x;
}
export function oneOf<T extends string>(v: unknown, field: string, allowed: T[], dflt: T): T {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "string" || !allowed.includes(v as T)) throw new HttpError(400, "BAD_INPUT", `${field}: must be one of ${allowed.join("|")}`, field);
  return v as T;
}
export function obj(v: unknown, field: string): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "BAD_INPUT", `${field}: not an object`, field);
  return v as Record<string, unknown>;
}
export const URI_RE = /^(https?:\/\/|ipfs:\/\/|ar:\/\/)[^\s]+$/;
