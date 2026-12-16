// Decimal string -> atomic units (string), exact, no floating point.
export function toAtomic(amount: string, decimals: number): string {
  const s = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("amount must be a positive decimal number");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("bad decimals");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`at most ${decimals} decimal places`);
  const atomic = (whole + frac.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "");
  if (BigInt(atomic) > 18446744073709551615n) throw new Error("amount exceeds u64");
  return atomic;
}

export const KNOWN_QUOTES: Record<string, string> = {
  So11111111111111111111111111111111111111112: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: "USD1",
};

export function quoteLabel(mint: string): string {
  return KNOWN_QUOTES[mint] ?? `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}
