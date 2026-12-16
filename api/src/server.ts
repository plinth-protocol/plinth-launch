// PLINTH LAUNCH v1 keyless API server. Stateless, no keys, no signing, no sending.
// Run: PLINTH_RPC=http://127.0.0.1:8911 PORT=8787 node src/server.ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ReadRpc } from "./rpc.ts";
import { HttpError } from "./validate.ts";
import { buildLaunch, buildRegister, buildClaim, buildAlt, buildWithdrawOwed, owedOf, integratorInfo, quotes, health } from "./builder.ts";

const RPC_URL = process.env.PLINTH_RPC ?? "https://api.mainnet-beta.solana.com";
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const MAX_BODY = 16 * 1024;

export const rpc = new ReadRpc(RPC_URL);

async function readBody(req: IncomingMessage): Promise<any> {
  let n = 0; const chunks: Buffer[] = [];
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw new HttpError(413, "BAD_INPUT", "body exceeds 16 KB"); chunks.push(c as Buffer); }
  if (!n) return {};
  try { const j = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (typeof j !== "object" || j === null || Array.isArray(j)) throw 0; return j; }
  catch { throw new HttpError(400, "BAD_INPUT", "body is not a JSON object"); }
}
function send(res: ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "cache-control": "no-store" });
  res.end(s);
}

export async function route(method: string, url: URL, body: () => Promise<any>): Promise<[number, unknown]> {
  const p = url.pathname.replace(/\/+$/, "");
  if (method === "GET" && p === "/v1/health") return [200, health(RPC_URL)];
  if (method === "GET" && p === "/v1/quotes") {
    const q = await quotes(rpc, url.searchParams.get("refresh") === "1");
    // The default list has launchable quotes only; ?all=1 also returns the excluded ones with their risk.
    const all = url.searchParams.get("all") === "1";
    const ok = q.rows.filter((r) => r.launchable), ex = q.rows.filter((r) => !r.launchable);
    return [200, { count: ok.length, totalOnChain: q.rows.length, excludedCount: ex.length, fetchedAt: new Date(q.at).toISOString(),
      quotes: all ? q.rows : ok, excluded: ex.map((r) => ({ quoteMint: r.quoteMint, globalConfig: r.globalConfig, reasons: r.risk.block })) }];
  }
  const im = p.match(/^\/v1\/integrator\/([^/]+)$/);
  if (method === "GET" && im) return [200, await integratorInfo(rpc, decodeURIComponent(im[1]), url.searchParams.get("quotes") ?? undefined)];
  if (method === "POST" && p === "/v1/launch") return [200, await buildLaunch(rpc, await body())];
  if (method === "POST" && p === "/v1/register") return [200, await buildRegister(rpc, await body())];
  if (method === "POST" && p === "/v1/claim") return [200, await buildClaim(rpc, await body())];
  if (method === "POST" && p === "/v1/alt") return [200, await buildAlt(rpc, await body())];
  if (method === "POST" && p === "/v1/withdraw-owed") return [200, await buildWithdrawOwed(rpc, await body())];
  const om = p.match(/^\/v1\/owed\/([^/]+)$/);
  if (method === "GET" && om) return [200, await owedOf(rpc, decodeURIComponent(om[1]), url.searchParams.get("mints"))];
  return [404, { error: "NOT_FOUND", message: `${method} ${p}` }];
}

export function makeServer() {
  return createServer(async (req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const [s, b] = await route(req.method ?? "GET", url, () => readBody(req));
      send(res, s, b);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message, field: e.field });
      send(res, 502, { error: "RPC", message: String((e as Error)?.message ?? e).slice(0, 400) });
    }
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("server.ts")) {
  makeServer().listen(PORT, HOST, () => console.log(`PLINTH API v1 ${HOST}:${PORT} rpc=${RPC_URL} (no keys, no signing)`));
}
