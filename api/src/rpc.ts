// Read-only JSON-RPC. Methods outside the allowlist (sendTransaction, requestAirdrop, ...) are refused in code.
// The API server uses RPC only through this module. The server has no keys and no send path.
import { PublicKey } from "@solana/web3.js";

export const READ_METHODS = new Set([
  "getLatestBlockhash", "getAccountInfo", "getMultipleAccounts", "getProgramAccounts",
  "getMinimumBalanceForRentExemption", "getTokenAccountsByOwner", "getSlot", "getTokenLargestAccounts",
]);

const FORBIDDEN_HOST = process.env.PLINTH_RPC_DENY ? new RegExp(process.env.PLINTH_RPC_DENY, "i") : /(?!)/; // optional operator denylist

export type AccountInfo = { owner: string; lamports: number; data: Buffer; executable: boolean } | null;

export class ReadRpc {
  calls = 0;
  byMethod: Record<string, number> = {};
  url: string;
  constructor(url: string) {
    this.url = url;
    if (FORBIDDEN_HOST.test(url)) throw new Error("forbidden host: " + url);
  }
  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    if (!READ_METHODS.has(method)) throw new Error("read-only RPC: method not allowed: " + method);
    this.calls++; this.byMethod[method] = (this.byMethod[method] ?? 0) + 1;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await fetch(this.url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(60_000),
        });
        if (r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); await sleep(800 * (attempt + 1)); continue; }
        const j: any = await r.json();
        if (j.error) throw new Error(`RPC ${method}: ${JSON.stringify(j.error)}`);
        return j.result as T;
      } catch (e) { lastErr = e; await sleep(500 * (attempt + 1)); }
    }
    throw lastErr;
  }
  async account(pk: PublicKey | string): Promise<AccountInfo> {
    const r = await this.call<any>("getAccountInfo", [String(pk), { encoding: "base64", commitment: "confirmed" }]);
    return toInfo(r?.value);
  }
  async accounts(pks: (PublicKey | string)[]): Promise<AccountInfo[]> {
    const out: AccountInfo[] = [];
    for (let i = 0; i < pks.length; i += 100) {
      const r = await this.call<any>("getMultipleAccounts", [pks.slice(i, i + 100).map(String), { encoding: "base64", commitment: "confirmed" }]);
      for (const v of r.value) out.push(toInfo(v));
    }
    return out;
  }
  async blockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const r = await this.call<any>("getLatestBlockhash", [{ commitment: "confirmed" }]);
    return r.value;
  }
  private rentCache = new Map<number, number>();
  async rent(size: number): Promise<number> {
    if (!this.rentCache.has(size)) this.rentCache.set(size, await this.call<number>("getMinimumBalanceForRentExemption", [size]));
    return this.rentCache.get(size)!;
  }
}

function toInfo(v: any): AccountInfo {
  if (!v) return null;
  return { owner: v.owner, lamports: v.lamports, executable: v.executable, data: Buffer.from(v.data[0], "base64") };
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
