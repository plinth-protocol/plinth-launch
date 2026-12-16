// Cloudflare Pages Function at /rpc (EXAMPLE, not deployed). Same handler as the Worker variant.
// Bindings/secrets (Pages project settings): RPC_LIMITER (rate limiting), ALLOWED_ORIGINS,
// PRIVATE_RPC_URL (secret, optional), PUBLIC_RPC_URL (optional).
import { handleRpc } from "../../rpc-proxy/rpc_proxy.mjs";

export async function onRequest(context) {
  return handleRpc(context.request, context.env);
}
