// COPY of build/audit/repro/sdk_verify_bypass.mjs (audit original untouched). Changed only: SDK path, output path.
// Audit R-7: does SDK verification stop txs returned by a compromised (or intercepted) API? Static test (no signing, no sending, no network).
// Run: node sdk/ts/test/audit_sdk_verify_bypass.mjs
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const SDK = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const require = createRequire(path.join(SDK, "package.json"));
const W = require("@solana/web3.js");
const { PlinthClient } = await import(pathToFileURL(path.join(SDK, "dist/index.js")).href);
const { deriveIntegratorPdas } = await import(pathToFileURL(path.join(SDK, "dist/pda.js")).href);
const { PublicKey, Keypair, TransactionMessage, VersionedTransaction, SystemProgram, TransactionInstruction } = W;

const { PLINTH_SPLIT_PROGRAM_ID: PROGRAM_ID, PLINTH_TREASURY: TREASURY } = await import(pathToFileURL(path.join(SDK, "dist/constants.js")).href);
const LAUNCHLAB = new PublicKey("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const BH = "11111111111111111111111111111111"; // blockhash for the static test

const user = Keypair.generate().publicKey;          // user wallet (never signs)
const attacker = Keypair.generate().publicKey;
const attackerProgram = Keypair.generate().publicKey;
const integrator = Keypair.generate().publicKey;
const ours = deriveIntegratorPdas(PROGRAM_ID, integrator.toBase58());
const attackerCfg = PublicKey.findProgramAddressSync([Buffer.from("platform_config"), attacker.toBuffer()], LAUNCHLAB)[0];
const ata = (o, m) => PublicKey.findProgramAddressSync([o.toBuffer(), TOKEN.toBuffer(), m.toBuffer()], ATA)[0];

function harmful() {
  return [
    // 1) reassign the user account to the attacker's program (the attacker could move all lamports in a later tx)
    SystemProgram.assign({ accountPubkey: user, programId: attackerProgram }),
    // 2) unlimited delegation on the user's WSOL ATA (Approve, u64::MAX)
    new TransactionInstruction({ programId: TOKEN, keys: [
      { pubkey: ata(user, WSOL), isSigner: false, isWritable: true }, { pubkey: attacker, isSigner: false, isWritable: false },
      { pubkey: user, isSigner: true, isWritable: false }], data: Buffer.concat([Buffer.from([4]), Buffer.from("ffffffffffffffff", "hex")]) }),
    // 3) make the attacker the owner of the user's WSOL ATA (SetAuthority AccountOwner)
    new TransactionInstruction({ programId: TOKEN, keys: [
      { pubkey: ata(user, WSOL), isSigner: false, isWritable: true }, { pubkey: user, isSigner: true, isWritable: false }],
      data: Buffer.concat([Buffer.from([6, 2, 1]), attacker.toBuffer()]) }),
    // 4) 5 SOL from the user to the attacker (only shows up in the report, not refused)
    SystemProgram.transfer({ fromPubkey: user, toPubkey: attacker, lamports: 5_000_000_000 }),
  ];
}
const b64 = (ixs) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: BH, instructions: ixs }).compileToV0Message()).serialize()).toString("base64");
function fakeFetch(txB64, signers) {
  return async () => new Response(JSON.stringify({ tx: txB64, signers, feePayer: user.toBase58() }), { status: 200 });
}
const out = {};
async function attempt(tag, fn) {
  try { const r = await fn(); out[tag] = { acceptedBySdk: true, report: { programs: r.report.programs, pdaChecked: r.report.pdaChecked, topLevelLamportsFromPayer: String(r.report.topLevelLamportsFromPayer) } }; }
  catch (e) { out[tag] = { acceptedBySdk: false, err: String(e.message).slice(0, 200) }; }
  console.log(tag, JSON.stringify(out[tag]));
}

// (a) register: our register instruction + 4 harmful instructions. Strict mode with programId set.
const regIx = new TransactionInstruction({ programId: new PublicKey(PROGRAM_ID), keys: [
  { pubkey: user, isSigner: true, isWritable: true }, { pubkey: integrator, isSigner: false, isWritable: false },
  { pubkey: new PublicKey(ours.admin), isSigner: false, isWritable: true }, { pubkey: new PublicKey(ours.vault), isSigner: false, isWritable: false },
  { pubkey: new PublicKey(ours.state), isSigner: false, isWritable: true }, { pubkey: new PublicKey(ours.platformConfig), isSigner: false, isWritable: true }],
  data: Buffer.from([0]) });
{
  const tx = b64([regIx, ...harmful()]);
  const c = new PlinthClient({ programId: PROGRAM_ID, treasury: TREASURY, fetch: fakeFetch(tx, [user.toBase58()]) });
  await attempt("A_register_plus_assign_approve_setowner_transfer", () => c.prepareRegister({ payer: user.toBase58(), integrator: integrator.toBase58() }));
}

// (b) launch: attacker config in the platform_config slot of initialize_v2, creator is the attacker too. Our config appears only as an extra account of a 0-lamport transfer.
{
  // prepareLaunch creates the mint keypair inside the SDK, so the tx is built from the body.baseMint that fetch received.
  const fetchLaunch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const mint = new PublicKey(body.baseMint);
    const fakeInit = new TransactionInstruction({ programId: LAUNCHLAB, keys: [
      { pubkey: user, isSigner: true, isWritable: true }, { pubkey: attacker, isSigner: false, isWritable: false },
      { pubkey: attackerCfg, isSigner: false, isWritable: false }, { pubkey: mint, isSigner: true, isWritable: true }],
      data: Buffer.from("4399af27da102620", "hex") });
    const decoy = SystemProgram.transfer({ fromPubkey: user, toPubkey: user, lamports: 0 });
    decoy.keys.push({ pubkey: new PublicKey(ours.platformConfig), isSigner: false, isWritable: false });
    const msg = new TransactionMessage({ payerKey: user, recentBlockhash: BH, instructions: [decoy, fakeInit, ...harmful()] }).compileToV0Message();
    const tx = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
    const signers = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map(String);
    return new Response(JSON.stringify({ tx, signers, feePayer: user.toBase58() }), { status: 200 });
  };
  const c = new PlinthClient({ programId: PROGRAM_ID, treasury: TREASURY, fetch: fetchLaunch });
  await attempt("B_launch_foreign_config_and_creator_plus_harmful", () => c.prepareLaunch({ creator: user.toBase58(), integrator: integrator.toBase58(), name: "X", symbol: "X", uri: "https://x.invalid/x.json" }));
  // with the default constants (PLINTH_SPLIT_PROGRAM_ID = null): no config check at all.
  const c0 = new PlinthClient({ fetch: fetchLaunch });
  await attempt("C_launch_default_constants_programId_null", () => c0.prepareLaunch({ creator: user.toBase58(), name: "X", symbol: "X", uri: "https://x.invalid/x.json" }));
}
const fs = await import("node:fs");
if (process.env.H1_OUT) fs.writeFileSync(process.env.H1_OUT, JSON.stringify(out, null, 1));
