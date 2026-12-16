// ?ref=<Solana wallet> parsing. No dependencies so it can be unit-tested and
// reused in edge code. A ref that is present but invalid is an error (launch is
// blocked) rather than a silent fallback to a direct launch.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAP: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) MAP[ALPHABET[i]] = i;

export function base58Decode(s: string): Uint8Array | null {
  if (s.length === 0) return null;
  const bytes: number[] = [];
  for (const ch of s) {
    const v = MAP[ch];
    if (v === undefined) return null;
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let k = 0; k < s.length && s[k] === "1"; k++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

/** base58, decodes to exactly 32 bytes, not the all-zero key (System Program ID). */
export function isValidSolAddress(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  const b = base58Decode(s);
  if (!b || b.length !== 32) return false;
  return b.some((x) => x !== 0);
}

export type RefResult =
  | { kind: "direct" } // no ref -> 100 % PLINTH
  | { kind: "integrator"; integrator: string }
  | { kind: "invalid"; raw: string; reason: string };

export function parseRef(search: string): RefResult {
  const params = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
  const all = params.getAll("ref");
  if (all.length === 0) return { kind: "direct" };
  if (all.length > 1) return { kind: "invalid", raw: all.join(","), reason: "more than one ref parameter" };
  const raw = all[0];
  if (raw === "") return { kind: "invalid", raw, reason: "empty ref" };
  if (raw !== raw.trim()) return { kind: "invalid", raw, reason: "whitespace in ref" };
  if (!isValidSolAddress(raw)) return { kind: "invalid", raw, reason: "not a valid Solana address" };
  return { kind: "integrator", integrator: raw };
}

/** Builds a no-code integrator link for the current page. */
export function buildRefLink(pageUrl: string, wallet: string): string {
  if (!isValidSolAddress(wallet)) throw new Error("not a valid Solana address");
  const u = new URL(pageUrl);
  u.search = "";
  u.hash = "";
  u.searchParams.set("ref", wallet);
  return u.toString();
}

/**
 * v1.0.2: base page for referral links. `siteUrl` (public/config.json) wins when it is an
 * http(s) URL without credentials; otherwise (null / invalid) the current page's origin and
 * path are used. Query and fragment are always dropped.
 */
export function refLinkBase(siteUrl: unknown, currentHref: string): string {
  if (typeof siteUrl === "string" && siteUrl.trim() !== "") {
    try {
      const u = new URL(siteUrl.trim());
      if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password) {
        u.search = "";
        u.hash = "";
        return u.toString();
      }
    } catch {
      /* fall through to the current page */
    }
  }
  const c = new URL(currentHref);
  return `${c.origin}${c.pathname}`;
}
