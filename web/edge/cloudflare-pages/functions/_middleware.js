// Cloudflare Pages Functions middleware (EXAMPLE, not deployed; no account created).
// Place the `functions/` folder at the Pages project root next to the built site.
// request.cf: country (ISO 3166-1 alpha-2, "T1" = Tor, "XX" = unknown), regionCode/region (ISO 3166-2).
// Same table as the /rpc proxy (functions/rpc.js): ../../geo_rules.mjs.
import { isBlockedGeo, cfGeo, blockedResponse } from "../../geo_rules.mjs";

export async function onRequest(context) {
  if (isBlockedGeo(cfGeo(context.request))) return blockedResponse();
  const res = await context.next();
  const out = new Response(res.body, res);
  out.headers.set("vary", "CF-IPCountry");
  return out;
}
