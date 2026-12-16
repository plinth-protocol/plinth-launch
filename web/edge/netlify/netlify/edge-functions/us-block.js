// Netlify Edge Function (EXAMPLE, not deployed; no account created).
// context.geo.country.code (ISO 3166-1 alpha-2) and context.geo.subdivision (ISO 3166-2) come from Netlify's edge.
// Note: the /rpc proxy is written for Cloudflare (edge/rpc-proxy); on Netlify it needs a port.
import { isBlockedGeo, blockedResponse } from "../../../geo_rules.mjs";

export default async (request, context) => {
  const g = context.geo ?? {};
  if (isBlockedGeo({ country: g.country?.code, regionCode: g.subdivision?.code, region: g.subdivision?.name })) return blockedResponse();
  return context.next();
};

export const config = { path: "/*" };
