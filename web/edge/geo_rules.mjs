// Shared edge rule set (mirror of src/geo.ts; test/web.test.ts + test/rpc_proxy.test.ts check parity).
// Used by the site edges (cloudflare-worker, cloudflare-pages, netlify) AND the /rpc proxy (rpc-proxy/).
// v1.0.2 table:
//   - United States and its territories                      US PR GU VI AS MP UM
//   - Tor exit traffic (Cloudflare country "T1")              policy.blockTor
//   - OFAC comprehensively sanctioned countries               CU IR KP SY
//     (SY: the Syria program was revoked by EO 14312 effective 2025-07-01; kept blocked as a
//      conservative choice - the owner may remove it)
//   - OFAC comprehensively sanctioned regions of Ukraine      Crimea (UA-43), Sevastopol (UA-40),
//     (EO 13685; EO 14065 so-called DNR / LNR)                Donetsk (UA-14), Luhansk (UA-09)
//     Region detection relies on Cloudflare request.cf.regionCode / region (IP geolocation,
//     first-level ISO 3166-2). IPs in those regions that geolocate to RU, or without a region,
//     are NOT caught by the code list; the region-name match below also runs for RU.
export const US_AND_TERRITORIES = ["US", "PR", "GU", "VI", "AS", "MP", "UM"];
export const OFAC_COMPREHENSIVE = ["CU", "IR", "KP", "SY"];
export const BLOCKED_COUNTRIES = [...US_AND_TERRITORIES, ...OFAC_COMPREHENSIVE];
export const BLOCKED_REGIONS = { UA: ["43", "40", "14", "09"] };
export const BLOCKED_REGION_NAME_COUNTRIES = ["UA", "RU"];
export const BLOCKED_REGION_NAMES = ["crimea", "sevastopol", "donetsk", "luhansk", "lugansk"];
export const DEFAULT_POLICY = { blockTor: true, blockUnknown: false };

export function isBlockedCountry(code, policy = DEFAULT_POLICY) {
  const c = String(code ?? "").trim().toUpperCase();
  if (c === "" || c === "XX") return policy.blockUnknown;
  if (c === "T1") return policy.blockTor;
  return BLOCKED_COUNTRIES.includes(c);
}

/** geo = { country, regionCode?, region? } (Cloudflare request.cf shape) */
export function isBlockedGeo(geo, policy = DEFAULT_POLICY) {
  const country = String(geo?.country ?? "").trim().toUpperCase();
  if (isBlockedCountry(country, policy)) return true;
  const rc = String(geo?.regionCode ?? "").trim().toUpperCase().replace(/^[A-Z]{2}-/, "");
  if (rc && (BLOCKED_REGIONS[country] ?? []).includes(rc)) return true;
  const name = String(geo?.region ?? "").trim().toLowerCase();
  if (name && BLOCKED_REGION_NAME_COUNTRIES.includes(country) && BLOCKED_REGION_NAMES.some((n) => name.includes(n))) return true;
  return false;
}

/** Cloudflare request -> geo object */
export function cfGeo(request) {
  const cf = request?.cf ?? {};
  return { country: cf.country ?? request?.headers?.get?.("cf-ipcountry") ?? null, regionCode: cf.regionCode ?? null, region: cf.region ?? null };
}

export const BLOCK_BODY = `<!doctype html><meta charset="utf-8"><title>Not available</title>
<body style="font-family:system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>Not available in your region</h1>
<p>This interface is not offered to persons in the United States or its territories, or in countries and regions under comprehensive U.S. sanctions.</p>
</body>`;

export function blockedResponse() {
  return new Response(BLOCK_BODY, {
    status: 451,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", vary: "CF-IPCountry" },
  });
}
