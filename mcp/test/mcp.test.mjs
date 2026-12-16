// Starts the MCP server over real stdio, lists tools, and calls them against
// the fake API (build/sdk/ts/test/fake_api.mjs) or a live local API if
// PLINTH_API_URL_LIVE is set.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import crypto from "node:crypto";

const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const edVerify = (msg, sig, pub) =>
  crypto.verify(null, Buffer.from(msg), { key: Buffer.concat([SPKI, Buffer.from(pub)]), format: "der", type: "spki" }, Buffer.from(sig));
import { startFakeApi, TEST_PROGRAM_ID, TEST_TREASURY } from "../../sdk/ts/test/fake_api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "src", "server.mjs");
let api, client, transport;

before(async () => {
  api = await startFakeApi();
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, PLINTH_API_URL: api.url },
    stderr: "pipe",
  });
  client = new Client({ name: "plinth-mcp-test", version: "0" });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  await api?.close();
});

const parse = (r) => JSON.parse(r.content[0].text);

test("lists the six tools with the 75 % and no-key notices", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "plinth_build_claim",
    "plinth_integrator_status",
    "plinth_launch_token",
    "plinth_list_quotes",
    "plinth_register_integrator",
    "plinth_withdraw_owed",
  ]);
  const launch = tools.find((t) => t.name === "plinth_launch_token");
  assert.match(launch.description, /75% of the platform fees/);
  assert.match(launch.description, /permanently/);
  assert.match(launch.description, /never asks for, receives, or stores a private key/);
  assert.ok(launch.inputSchema.properties.wallet);
  assert.ok(!JSON.stringify(launch.inputSchema).match(/secret|privateKey|seed/i));
  console.log("TOOLS", JSON.stringify(names));
});

test("plinth_launch_token: wallet becomes integrator; tx needs only the wallet signature", async () => {
  const wallet = Keypair.generate();
  const r = await client.callTool({
    name: "plinth_launch_token",
    arguments: { wallet: wallet.publicKey.toBase58(), name: "Agent Cat", symbol: "ACAT", uri: "https://x/acat.json" },
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const out = parse(r);
  assert.equal(out.integrator, wallet.publicKey.toBase58());
  assert.equal(out.feeSplit.integrator, "75%");
  assert.equal(out.verification.pdaChecked, true);
  assert.equal(api.calls.at(-1).body.integrator, wallet.publicKey.toBase58());
  assert.equal(api.calls.at(-1).body.creator, wallet.publicKey.toBase58());
  assert.equal(api.calls.at(-1).body.baseMint, out.mint);
  const tx = VersionedTransaction.deserialize(Buffer.from(out.transaction, "base64"));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const mintIdx = keys.indexOf(out.mint);
  assert.ok(mintIdx > 0);
  assert.ok(tx.signatures[mintIdx].some((b) => b !== 0), "mint pre-signed");
  assert.ok(tx.signatures[0].every((b) => b === 0), "wallet not signed yet");
  tx.sign([wallet]);
  const msg = tx.message.serialize();
  for (let i = 0; i < tx.message.header.numRequiredSignatures; i++) {
    assert.ok(edVerify(msg, tx.signatures[i], tx.message.staticAccountKeys[i].toBytes()));
  }
  console.log("LAUNCH_SUMMARY", JSON.stringify({ mint: out.mint, verification: out.verification }));
});

test("directLaunch=true sends no integrator", async () => {
  const wallet = Keypair.generate().publicKey.toBase58();
  const r = await client.callTool({
    name: "plinth_launch_token",
    arguments: { wallet, name: "D", symbol: "D", uri: "u", directLaunch: true },
  });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.equal(parse(r).feeSplit.plinth, "100%");
  assert.equal(api.calls.at(-1).body.integrator, undefined);
});

test("register, status, claim, quotes", async () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const reg = parse(await client.callTool({ name: "plinth_register_integrator", arguments: { payer } }));
  assert.equal(reg.integrator, payer);
  const st = parse(await client.callTool({ name: "plinth_integrator_status", arguments: { integrator: payer } }));
  assert.equal(st.status.pdas.vault, st.locallyDerived.vault);
  assert.equal(st.pdaChecked, true);
  const cl = parse(
    await client.callTool({
      name: "plinth_build_claim",
      arguments: { payer, integrator: payer, kind: "curve", quoteMint: "So11111111111111111111111111111111111111112" },
    }),
  );
  assert.equal(cl.verification.pdaChecked, true);
  const q = parse(await client.callTool({ name: "plinth_list_quotes", arguments: { search: "so111" } }));
  assert.equal(q.count, 1);
  const all = parse(await client.callTool({ name: "plinth_list_quotes", arguments: {} }));
  assert.equal(all.count, 3);
});

test("bad address is rejected without calling the API", async () => {
  const n = api.calls.length;
  const r = await client.callTool({
    name: "plinth_launch_token",
    arguments: { wallet: "not-an-address", name: "x", symbol: "x", uri: "u" },
  });
  assert.equal(r.isError, true);
  assert.equal(api.calls.length, n);
});

test("H1: a compromised API (Assign / Approve / foreign config) gets an error from every tx tool, nothing signed", async () => {
  for (const mode of ["assign", "approve", "redirect_config", "transfer_out"]) {
    const bad = await startFakeApi({ mode });
    const t = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, PLINTH_API_URL: bad.url }, stderr: "pipe" });
    const c = new Client({ name: "h1", version: "0" });
    await c.connect(t);
    try {
      const w = Keypair.generate().publicKey.toBase58();
      const r = await c.callTool({ name: "plinth_launch_token", arguments: { wallet: w, name: "X", symbol: "X", uri: "https://x/x.json" } });
      assert.equal(r.isError, true, `${mode}: ${r.content[0].text}`);
      assert.doesNotMatch(r.content[0].text, /"transaction"/);
      if (mode !== "redirect_config") {
        const reg = await c.callTool({ name: "plinth_register_integrator", arguments: { payer: w } });
        assert.equal(reg.isError, true, mode);
        const cl = await c.callTool({ name: "plinth_build_claim", arguments: { payer: w, integrator: w, kind: "curve", quoteMint: "So11111111111111111111111111111111111111112" } });
        assert.equal(cl.isError, true, mode);
      }
    } finally {
      await c.close();
      await bad.close();
    }
  }
});

test("split launch: tool returns 2 ordered transactions (register first), mint signs only the last", async () => {
  const api = await startFakeApi({ mode: "split" });
  const t = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, PLINTH_API_URL: api.url }, stderr: "pipe" });
  const c = new Client({ name: "split", version: "0" });
  await c.connect(t);
  try {
    const w = Keypair.generate().publicKey.toBase58();
    const r = await c.callTool({ name: "plinth_launch_token", arguments: { wallet: w, name: "X", symbol: "X", uri: "https://x/x.json" } });
    assert.notEqual(r.isError, true, r.content[0].text);
    const out = JSON.parse(r.content[0].text);
    assert.equal(out.transactions.length, 2);
    assert.deepEqual(out.verifiedInstructions[0], ["plinth_split.register"]);
    assert.equal(out.transactions[1], out.transaction);
    assert.match(out.encoding, /send \[0\] \(register\) first/);
  } finally {
    await c.close();
    await api.close();
  }
});


test("v0.2: plinth_build_claim kind=withheld and plinth_withdraw_owed return verified unsigned txs; malicious API refused", async () => {
  const w = Keypair.generate().publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  for (const [mode, ok] of [["good", true], ["owed_redirect", false], ["harvest_payer", false]]) {
    const api = await startFakeApi({ mode });
    const t = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, PLINTH_API_URL: api.url }, stderr: "pipe" });
    const c = new Client({ name: "v02", version: "0" });
    await c.connect(t);
    try {
      const r = await c.callTool({ name: "plinth_build_claim", arguments: { payer: w, integrator: w, kind: "withheld", mint } });
      assert.equal(r.isError === true, !ok, `${mode}: ${r.content[0].text}`);
      if (ok) assert.deepEqual(JSON.parse(r.content[0].text).verifiedInstructions[0], ["ComputeBudget.SetComputeUnitLimit", "Token2022.HarvestWithheldTokensToMint", "plinth_split.claim_withheld"]);
      const wd = await c.callTool({ name: "plinth_withdraw_owed", arguments: { recipient: w, mint } });
      if (mode !== "harvest_payer") assert.equal(wd.isError === true, !ok, `${mode}: ${wd.content[0].text}`);
      if (ok) assert.match(JSON.parse(wd.content[0].text).keyNotice, /never asks for/);
    } finally {
      await c.close();
      await api.close();
    }
  }
});

test("v1.2: plinth_build_claim kind=lp returns [lookup table tx, claim tx] in order", async () => {
  const api = await startFakeApi({ mode: "lp_alt2" });
  const t = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, PLINTH_API_URL: api.url }, stderr: "pipe" });
  const c = new Client({ name: "lp", version: "0" });
  await c.connect(t);
  try {
    const w = Keypair.generate().publicKey.toBase58();
    const r = await c.callTool({ name: "plinth_build_claim", arguments: { payer: w, integrator: w, kind: "lp", pool: Keypair.generate().publicKey.toBase58() } });
    assert.notEqual(r.isError, true, r.content[0].text);
    const out = JSON.parse(r.content[0].text);
    assert.equal(out.transactions.length, 2);
    assert.equal(out.transactions[1], out.transaction);
  } finally {
    await c.close();
    await api.close();
  }
});

test("default API URL: unset PLINTH_API_URL -> hosted builder; set -> that URL (local API)", async () => {
  const { makeClient } = await import("../src/tools.mjs");
  assert.equal(makeClient({}).baseUrl, "https://plinth-launch.atlas-edge.workers.dev/api");
  assert.equal(makeClient({ PLINTH_API_URL: "" }).baseUrl, "https://plinth-launch.atlas-edge.workers.dev/api");
  assert.equal(makeClient({ PLINTH_API_URL: "http://127.0.0.1:8787/" }).baseUrl, "http://127.0.0.1:8787");
});
