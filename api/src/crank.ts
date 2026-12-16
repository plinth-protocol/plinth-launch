// Settlement crank: walks the configured integrators and builds a claim tx when unclaimed curve fees exceed the threshold.
// Default: print only, no signing. Signs and sends only with --send + --keypair. A non-local RPC also needs --i-understand-mainnet.
// Examples:
//   node src/crank.ts --config crank.example.json                         (print only)
//   node src/crank.ts --config crank.example.json --rpc http://127.0.0.1:8911 --keypair <test keypair path> --send
import { readFileSync, appendFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { ReadRpc } from "./rpc.ts";
import { integratorInfo, buildClaim } from "./builder.ts";

type CrankConfig = {
  rpc?: string;
  payer?: string; // fee payer address for txs in print-only mode (never signs)
  integrators: { integrator: string; quotes?: string[]; lp?: boolean }[];
  thresholds?: { default?: string; perQuote?: Record<string, string> };
  logFile?: string;
};

function args(argv: string[]) {
  const o: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    if (["send", "i-understand-mainnet", "json"].includes(k)) o[k] = true; else o[k] = argv[++i];
  }
  return o;
}
const isLocal = (u: string) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(u);

export async function runCrank(cfg: CrankConfig, opt: { rpc: string; keypairPath?: string; send?: boolean; mainnetOk?: boolean }) {
  const rpc = new ReadRpc(opt.rpc);
  let signer: import("@solana/web3.js").Keypair | null = null;
  if (opt.send) {
    if (!opt.keypairPath) throw new Error("--send requires --keypair");
    if (!isLocal(opt.rpc) && !opt.mainnetOk) throw new Error("signing and sending on a non-local RPC requires --i-understand-mainnet");
    const { Keypair } = await import("@solana/web3.js");
    signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(opt.keypairPath, "utf8")))); // taken by path only; its contents are never printed or logged.
  }
  const payer = signer ? signer.publicKey.toBase58() : cfg.payer;
  if (!payer) throw new Error("print-only mode requires config.payer (the address that pays fees)");
  const dflt = BigInt(cfg.thresholds?.default ?? "1000000");
  const results: any[] = [];
  for (const it of cfg.integrators) {
    const info = await integratorInfo(rpc, it.integrator, it.quotes?.join(","));
    if (!info.registered || !info.configCheck.ok) { results.push({ integrator: it.integrator, skip: info.registered ? "configCheck failed" : "not registered" }); continue; }
    for (const u of info.unclaimedCurve) {
      const th = BigInt(cfg.thresholds?.perQuote?.[u.quoteMint] ?? dflt);
      if (BigInt(u.amount) < th) { results.push({ integrator: it.integrator, quoteMint: u.quoteMint, amount: u.amount, skip: `below threshold ${th}` }); continue; }
      const r: any = await buildClaim(rpc, { payer, integrator: it.integrator, kind: "curve", quoteMint: u.quoteMint });
      const row: any = { integrator: it.integrator, kind: "curve", quoteMint: u.quoteMint, amount: u.amount, expectedSplit: r.expectedSplit, summary: r.summary };
      if (signer) row.sent = await signAndSend(opt.rpc, r, signer);
      else row.unsignedTx = r.tx;
      results.push(row);
    }
    if (it.lp) for (const n of info.feeNfts) {
      try {
        const r = await buildClaim(rpc, { payer, integrator: it.integrator, kind: "lp", pool: n.pool });
        const row: any = { integrator: it.integrator, kind: "lp", pool: n.pool, summary: r.summary };
        if (signer) row.sent = await signAndSend(opt.rpc, r, signer); else row.unsignedTx = r.tx;
        results.push(row);
      } catch (e) { results.push({ integrator: it.integrator, kind: "lp", pool: n.pool, error: String((e as Error).message) }); }
    }
  }
  return { mode: signer ? "send" : "print-only", rpc: opt.rpc, payer, readRpcCalls: rpc.byMethod, results };
}

/** Send path: only when the crank operator chose --send. The API server never uses this function.
 *  v1.2: sends txs[] in order (including the lookup-table tx for lp). The next tx is sent only after the previous one confirmed successfully. */
async function signAndSend(rpcUrl: string, r: any, signer: import("@solana/web3.js").Keypair) {
  const { Connection, VersionedTransaction } = await import("@solana/web3.js");
  const conn = new Connection(rpcUrl, "confirmed");
  const list: { tx: string; signers: string[]; purpose: string }[] = Array.isArray(r.txs) && r.txs.length ? r.txs : [{ tx: r.tx, signers: r.signers, purpose: "claim" }];
  const out: { purpose: string; sig: string; err: unknown }[] = [];
  for (const it of list) {
    if (it.signers.length !== 1 || it.signers[0] !== signer.publicKey.toBase58()) throw new Error("a crank tx must have exactly one signer, the operator");
    const tx = VersionedTransaction.deserialize(Buffer.from(it.tx, "base64"));
    tx.sign([signer]);
    const sig = await conn.sendRawTransaction(tx.serialize());
    const c = await conn.confirmTransaction({ signature: sig, blockhash: r.recentBlockhash, lastValidBlockHeight: r.lastValidBlockHeight }, "confirmed");
    out.push({ purpose: it.purpose, sig, err: c.value.err });
    if (c.value.err) break;
    if (it.purpose === "alt") await new Promise((res) => setTimeout(res, 1200)); // a lookup table is usable from the slot after it is extended
  }
  const last = out[out.length - 1];
  return { sig: last.sig, err: last.err, all: out };
}

if (process.argv[1]?.endsWith("crank.ts")) {
  const a = args(process.argv.slice(2));
  const cfg: CrankConfig = JSON.parse(readFileSync(String(a.config ?? "crank.example.json"), "utf8"));
  const rpcUrl = String(a.rpc ?? cfg.rpc ?? "https://api.mainnet-beta.solana.com");
  for (const it of cfg.integrators) new PublicKey(it.integrator);
  const res = await runCrank(cfg, { rpc: rpcUrl, keypairPath: a.keypair as string | undefined, send: !!a.send, mainnetOk: !!a["i-understand-mainnet"] });
  const s = JSON.stringify(res, null, 1);
  console.log(s);
  if (cfg.logFile) appendFileSync(cfg.logFile, JSON.stringify({ at: new Date().toISOString(), ...res, results: res.results.map((x: any) => ({ ...x, unsignedTx: x.unsignedTx ? `<${x.unsignedTx.length} b64>` : undefined })) }) + "\n");
}
