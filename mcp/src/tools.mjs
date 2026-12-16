// PLINTH LAUNCH MCP server (stdio).
// Principle: this server never receives, stores, or uses the agent's private key.
// It returns unsigned transactions; only a launch tx also carries the signature of a fresh
// mint key, made over the blockhash returned with it (the key is then discarded). The agent's
// own wallet signs and sends them.
//
// Env:
//   PLINTH_API_URL     base URL of the keyless PLINTH API (default: the SDK's DEFAULT_BASE_URL,
//                      https://plinth-launch.atlas-edge.workers.dev/api; local API: http://127.0.0.1:8787)
//   PLINTH_PROGRAM_ID  plinth_split program ID (enables local PDA verification)
//   PLINTH_TREASURY    PLINTH treasury address (direct launches)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Connection, Keypair } from "@solana/web3.js";
import {
  PlinthClient,
  isValidAddress,
  deriveIntegratorPdas,
  INTEGRATOR_SHARE_BPS,
} from "@plinth-protocol/launch";

const VERSION = "1.0.0";
const SHARE_PCT = INTEGRATOR_SHARE_BPS / 100; // 75

/** Deployment constants come from the @plinth-protocol/launch package; env overrides only for local test deployments. */
export function makeClient(env = process.env) {
  const opts = { baseUrl: env.PLINTH_API_URL || undefined };
  if (env.PLINTH_PROGRAM_ID) opts.programId = env.PLINTH_PROGRAM_ID;
  if (env.PLINTH_TREASURY) opts.treasury = env.PLINTH_TREASURY;
  return new PlinthClient(opts);
}

const addr = (what) =>
  z
    .string()
    .describe(`${what} (base58 Solana address)`)
    .refine((s) => isValidAddress(s), { message: "invalid Solana address" });

const KEY_NOTICE =
  "This tool never asks for, receives, or stores a private key. It returns a transaction; sign it with your own wallet.";

const json = (obj) => ({
  content: [{ type: "text", text: JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }],
});
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `error: ${e?.message ?? String(e)}` }] });

function verificationView(report) {
  return {
    feePayer: report.feePayer,
    requiredSigners: report.requiredSigners,
    programs: report.programs,
    pdaChecked: report.pdaChecked,
    platformConfig: report.platformConfig ?? null,
    vault: report.vault ?? null,
    topLevelLamportsFromPayer: report.topLevelLamportsFromPayer.toString(),
    recentBlockhash: report.recentBlockhash,
  };
}

export function buildServer(client = makeClient(), rpcUrl = process.env.PLINTH_RPC_URL) {
  // Optional read-only RPC, used only to read address lookup tables for claim_lp verification.
  const rpcConnection = rpcUrl ? new Connection(rpcUrl, "confirmed") : null;
  const server = new McpServer({ name: "plinth-launch", version: VERSION });

  server.registerTool(
    "plinth_launch_token",
    {
      title: "Build a token launch transaction (Raydium LaunchLab via PLINTH)",
      description:
        `Builds a Solana transaction that launches a new token on Raydium LaunchLab through PLINTH. ` +
        `Pass your wallet address. By default that same address becomes the integrator: ` +
        `${SHARE_PCT}% of the platform fees of every token launched with it (curve platform fee and the platform half of graduated LP fees) ` +
        `go to that address permanently, split by an immutable on-chain program with no admin key; PLINTH keeps ${100 - SHARE_PCT}%. ` +
        `Integrator registration, if not done yet, is paid inside the same transaction by your wallet (about 0.003-0.005 SOL rent, one time). ` +
        `A fresh mint key is generated here, signs the launch transaction over the blockhash returned with it, and is discarded. ` +
        `Add only your wallet's signature: do not modify the message (a new blockhash would invalidate the mint signature, and this server cannot renew it) ` +
        `and send before that blockhash expires (about 60 seconds). If it expires, call this tool again for a fresh transaction. ` +
        `(The Plinth SDK and web app keep the mint key until sending instead: they re-stamp each transaction with the latest blockhash right before the wallet signs, then add the mint signature.) ` +
        KEY_NOTICE,
      inputSchema: {
        wallet: addr("Your wallet: fee payer, signer and token creator"),
        name: z.string().min(1).max(32).describe("Token name"),
        symbol: z.string().min(1).max(10).describe("Token symbol (max 10 chars)"),
        uri: z.string().min(1).max(200).describe("Metadata JSON URI (name, symbol, description, image)"),
        quoteMint: addr("Quote token mint; must be a Raydium LaunchLab quote, see plinth_list_quotes").default(
          "So11111111111111111111111111111111111111112",
        ),
        integrator: addr("Integrator address receiving 75% of platform fees; defaults to wallet").optional(),
        directLaunch: z
          .boolean()
          .optional()
          .describe("true = no integrator (100% of platform fees to PLINTH). Default false."),
        initialBuy: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Optional initial buy in quote atomic units (e.g. lamports for SOL)"),
        slippageBps: z.number().int().min(0).max(5000).optional().describe("Initial buy slippage, default 100"),
        computeUnitPrice: z.string().regex(/^\d+$/).optional().describe("Priority fee, microlamports per CU"),
      },
    },
    async (a) => {
      try {
        const integrator = a.directLaunch ? undefined : (a.integrator ?? a.wallet);
        const mintKp = Keypair.generate();
        const mint = mintKp.publicKey.toBase58();
        // Same exact instruction-level verification as the SDK (audit H1): any instruction
        // outside the locally rebuilt list is refused before anything is signed.
        const prep = await client.prepareLaunch(
          {
            creator: a.wallet,
            name: a.name,
            symbol: a.symbol,
            uri: a.uri,
            quoteMint: a.quoteMint,
            integrator,
            initialBuy: a.initialBuy ? { amountIn: a.initialBuy, slippageBps: a.slippageBps } : undefined,
            computeUnitPrice: a.computeUnitPrice,
          },
          { mintKeypair: mintKp },
        );
        const resp = prep.response;
        const report = prep.report;
        const tx = prep.tx;
        const txs = prep.txs;
        tx.sign([mintKp]); // mint-only partial signature on the launch tx; mintKp goes out of scope here
        return json({
          transaction: Buffer.from(tx.serialize()).toString("base64"),
          transactions: txs.map((t) => Buffer.from(t.serialize()).toString("base64")),
          encoding: "base64 VersionedTransaction(s). The launch tx (the last entry) already carries the new mint's signature over the blockhash returned here; add your wallet's signature without changing the message, blockhash included. If `transactions` has 2 entries, send [0] (register) first and wait for confirmation, then [1] (launch) before its blockhash expires; if it expired, call plinth_launch_token again (the integrator is then registered, so you get a single launch tx with a fresh blockhash and a fresh mint signature).",
          verifiedInstructions: prep.policy.map((p) => p.matched),
          verificationNotes: prep.notes,
          mint,
          integrator: integrator ?? null,
          feeSplit: integrator
            ? { integrator: `${SHARE_PCT}%`, plinth: `${100 - SHARE_PCT}%`, note: "of platform fees, enforced on-chain, permanent" }
            : { plinth: "100%", note: "direct launch, no integrator" },
          verification: verificationView(report),
          apiSummary: resp.summary ?? null,
          cost: resp.cost ?? null,
          warnings: resp.warnings ?? [],
          lastValidBlockHeight: resp.lastValidBlockHeight ?? null,
          next: "Sign with your wallet (do not alter the message or its blockhash; the mint signature covers it) and send to a Solana RPC within ~60s. If the blockhash expires, call plinth_launch_token again.",
          keyNotice: KEY_NOTICE,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plinth_register_integrator",
    {
      title: "Build an integrator registration transaction",
      description:
        `Registers an integrator address with PLINTH so that launches carrying it route ${SHARE_PCT}% of platform fees ` +
        `to it permanently (immutable split program, no admin key). Usually unnecessary: the first launch with a new ` +
        `integrator registers it in the same transaction. The payer wallet pays the rent (about 0.003-0.005 SOL, one time). ` +
        KEY_NOTICE,
      inputSchema: {
        payer: addr("Wallet that pays and signs"),
        integrator: addr("Integrator address; defaults to payer").optional(),
      },
    },
    async (a) => {
      try {
        const integrator = a.integrator ?? a.payer;
        const prep = await client.prepareRegister({ payer: a.payer, integrator });
        const cost = prep.response.cost ?? null;
        return json({
          transaction: prep.response.tx,
          encoding: "base64 unsigned VersionedTransaction",
          integrator,
          alreadyRegistered: prep.response.alreadyRegistered ?? null,
          cost,
          verification: verificationView(prep.report),
          keyNotice: KEY_NOTICE,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plinth_integrator_status",
    {
      title: "Integrator status",
      description:
        `Shows whether an address is registered as a PLINTH integrator, its deterministic fee vault, and what the API reports ` +
        `(launches, claimable fees). The integrator receives ${SHARE_PCT}% of platform fees. Read-only.`,
      inputSchema: { integrator: addr("Integrator address") },
    },
    async (a) => {
      try {
        // client.integrator() refuses any PDA that differs from local derivation (when programId is set)
        const status = await client.integrator(a.integrator);
        const local = client.programId ? deriveIntegratorPdas(client.programId, a.integrator) : null;
        return json({ status, locallyDerived: local, pdaChecked: Boolean(local) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plinth_build_claim",
    {
      title: "Build a fee claim-and-split transaction",
      description:
        `Builds the permissionless claim transaction: platform fees in the integrator's vault are split on-chain, ` +
        `${SHARE_PCT}% to the integrator and ${100 - SHARE_PCT}% to PLINTH (rounding dust to PLINTH). Anyone may pay for it; ` +
        `kind=curve claims bonding-curve platform fees for one quote mint (quoteMint); kind=lp collects graduated LP fees for one ` +
        `CPMM pool (pool; a LaunchLab pool address is resolved to its graduated pool), paying 50% to that token's creator first; ` +
        `kind=withheld harvests Token-2022 transfer-fee withholdings of a base mint launched under this integrator (mint) and splits ` +
        `them 50% creator, then ${SHARE_PCT}/${100 - SHARE_PCT} integrator/PLINTH. If a recipient's token account is frozen or unusable, ` +
        `its share goes to an "owed" account that only that recipient can withdraw later (plinth_withdraw_owed). ` +
        `Returns transactions in send order (kind=lp may first need a lookup-table tx: send it, wait for confirmation, then the claim). ` +
        KEY_NOTICE,
      inputSchema: {
        payer: addr("Wallet that pays and signs"),
        integrator: addr("Integrator whose vault is claimed"),
        kind: z.enum(["curve", "lp", "withheld"]),
        quoteMint: addr("kind=curve: quote mint to claim; kind=withheld: the pool's quote (default SOL)").optional(),
        pool: addr("kind=lp: CPMM pool (or LaunchLab pool) address").optional(),
        lookupTable: addr("kind=lp: existing address lookup table for this pool (needs PLINTH_RPC_URL to verify)").optional(),
        mint: addr("kind=withheld: Token-2022 base mint with transfer fee").optional(),
      },
    },
    async (a) => {
      try {
        const base = { payer: a.payer, integrator: a.integrator };
        const p =
          a.kind === "curve"
            ? { ...base, kind: "curve", quoteMint: a.quoteMint }
            : a.kind === "lp"
              ? { ...base, kind: "lp", pool: a.pool, ...(a.lookupTable ? { lookupTable: a.lookupTable } : {}) }
              : { ...base, kind: "withheld", mint: a.mint, ...(a.quoteMint ? { quoteMint: a.quoteMint } : {}) };
        const prep = await client.prepareClaim(p, rpcConnection ? { connection: rpcConnection } : {});
        return json({
          transaction: prep.response.tx,
          transactions: prep.txs.map((t) => Buffer.from(t.serialize()).toString("base64")),
          encoding: "base64 unsigned VersionedTransaction(s), in send order. If there are 2, send [0] (lookup table), wait for confirmation, then [1].",
          verifiedInstructions: prep.policy.map((x) => x.matched),
          recipients: prep.response.recipients ?? null,
          expected: prep.response.expected ?? prep.response.expectedSplit ?? null,
          warnings: prep.response.warnings ?? [],
          verification: verificationView(prep.report),
          keyNotice: KEY_NOTICE,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plinth_withdraw_owed",
    {
      title: "Withdraw your own owed balance",
      description:
        "If a claim could not pay you directly (your token account was frozen, closed/reassigned, or required a memo), your share " +
        "was kept in an 'owed' account that only you can withdraw. This builds that withdrawal: recipient = the wallet that signs " +
        "and pays; destination = your own token account (default: your associated token account). Nobody else can move it. " +
        KEY_NOTICE,
      inputSchema: {
        recipient: addr("Your wallet (the owed recipient); it must sign"),
        mint: addr("Token mint of the owed balance"),
        destination: addr("Token account owned by you (default: your associated token account)").optional(),
      },
    },
    async (a) => {
      try {
        const prep = await client.prepareWithdrawOwed({ recipient: a.recipient, mint: a.mint, ...(a.destination ? { destination: a.destination } : {}) });
        return json({
          transaction: prep.response.tx,
          encoding: "base64 unsigned VersionedTransaction; sign with the recipient wallet",
          owed: prep.response.owed ?? null,
          destination: prep.response.destination ?? a.destination ?? null,
          verifiedInstructions: prep.policy.map((x) => x.matched),
          warnings: prep.response.warnings ?? [],
          keyNotice: KEY_NOTICE,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plinth_list_quotes",
    {
      title: "List launchable quote tokens",
      description:
        "Lists quote tokens a new token can be paired with (Raydium LaunchLab GlobalConfig quotes, read on-chain by the API). Read-only.",
      inputSchema: {
        search: z.string().max(64).optional().describe("Filter by quote mint or GlobalConfig address substring"),
        limit: z.number().int().min(1).max(1000).default(50),
      },
    },
    async (a) => {
      try {
        const q = await client.quotes(a.search);
        return json({ count: q.length, quotes: q.slice(0, a.limit) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
