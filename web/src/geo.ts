// Access gate. The same rule table lives in edge/geo_rules.mjs for hosting edges and the /rpc
// proxy; test/web.test.ts and test/rpc_proxy.test.ts check both agree.
// Policy [assumption, owner to confirm before day 19]: block the United States and its
// territories, Tor exit traffic (Cloudflare "T1"), OFAC comprehensively sanctioned countries
// (CU IR KP SY) and regions (Crimea UA-43, Sevastopol UA-40, Donetsk UA-14, Luhansk UA-09);
// allow unknown ("XX") unless blockUnknown is set.

export const US_AND_TERRITORIES: readonly string[] = ["US", "PR", "GU", "VI", "AS", "MP", "UM"];
export const OFAC_COMPREHENSIVE: readonly string[] = ["CU", "IR", "KP", "SY"];
export const BLOCKED_COUNTRIES: readonly string[] = [...US_AND_TERRITORIES, ...OFAC_COMPREHENSIVE];
export const BLOCKED_REGIONS: Readonly<Record<string, readonly string[]>> = { UA: ["43", "40", "14", "09"] };
export const BLOCKED_REGION_NAME_COUNTRIES: readonly string[] = ["UA", "RU"];
export const BLOCKED_REGION_NAMES: readonly string[] = ["crimea", "sevastopol", "donetsk", "luhansk", "lugansk"];

export interface GeoPolicy {
  blockTor: boolean;
  blockUnknown: boolean;
}

export const DEFAULT_POLICY: GeoPolicy = { blockTor: true, blockUnknown: false };

export function isBlockedCountry(code: string | null | undefined, policy: GeoPolicy = DEFAULT_POLICY): boolean {
  const c = (code ?? "").trim().toUpperCase();
  if (c === "" || c === "XX") return policy.blockUnknown;
  if (c === "T1") return policy.blockTor;
  return BLOCKED_COUNTRIES.includes(c);
}

export interface Geo {
  country?: string | null;
  regionCode?: string | null;
  region?: string | null;
}

export function isBlockedGeo(geo: Geo | null | undefined, policy: GeoPolicy = DEFAULT_POLICY): boolean {
  const country = (geo?.country ?? "").trim().toUpperCase();
  if (isBlockedCountry(country, policy)) return true;
  const rc = (geo?.regionCode ?? "").trim().toUpperCase().replace(/^[A-Z]{2}-/, "");
  if (rc && (BLOCKED_REGIONS[country] ?? []).includes(rc)) return true;
  const name = (geo?.region ?? "").trim().toLowerCase();
  if (name && BLOCKED_REGION_NAME_COUNTRIES.includes(country) && BLOCKED_REGION_NAMES.some((n) => name.includes(n))) return true;
  return false;
}

/** Front-end gate: both self-declarations must be checked before any tx is requested. */
export function selfDeclarationOk(notUsPerson: boolean, acceptedTerms: boolean): boolean {
  return notUsPerson === true && acceptedTerms === true;
}
