// Cloudflare Worker in front of static assets + the /rpc proxy (EXAMPLE, not deployed; no account created).
// Config: wrangler.toml.example in this folder. Geo table: ../geo_rules.mjs (shared with the /rpc proxy).
import { isBlockedGeo, cfGeo, blockedResponse } from "../geo_rules.mjs";
import { handleRpc } from "../rpc-proxy/rpc_proxy.mjs";

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/rpc") return handleRpc(request, env); // geo, origin, rate limit, allowlist inside
    if (isBlockedGeo(cfGeo(request))) return blockedResponse();
    return env.ASSETS.fetch(request);
  },
};
