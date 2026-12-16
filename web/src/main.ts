import "./polyfill.ts";
import { Connection } from "@solana/web3.js";
import { PlinthClient, type PreparedTx, type QuoteInfo } from "@plinth-protocol/launch";
import { parseRef, buildRefLink, isValidSolAddress, refLinkBase, type RefResult } from "./ref.ts";
import { selfDeclarationOk } from "./geo.ts";
import { toAtomic, quoteLabel, KNOWN_QUOTES } from "./units.ts";
import { solanaWallets, onWalletsChanged, connect, signTransactionBytes, type Connected } from "./wallet.ts";
import { sendPrepared } from "./send.ts";
import { WalletChangeRefused } from "./walletdiff.ts";
import { TRUST, explorerAddress, explorerTx } from "./trust.ts";

const WSOL = "So11111111111111111111111111111111111111112";

interface Config {
  /** null until the day-19 API host is set */
  apiBaseUrl: string | null;
  rpcUrl: string;
  chain: string;
  programId: string | null;
  treasury: string | null;
  explorer: string;
  /** v1.0.2: public site URL for referral links; null = current page */
  siteUrl?: string | null;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const setMsg = (id: string, s: string, danger = false) => {
  const el = $(id);
  el.textContent = s;
  el.classList.toggle("danger", danger);
};
const status = (s: string) => setMsg("status", s);
const errText = (e: unknown) => (e instanceof WalletChangeRefused ? e.message : `Error: ${(e as Error).message}`);

let cfg: Config;
let client: PlinthClient | null = null;
const api = (): PlinthClient => {
  if (!client) throw new Error("The launch API is not configured on this site yet (config.json apiBaseUrl).");
  return client;
};
let quotes: QuoteInfo[] = [];
let conn: Connected | null = null;
let prepared: PreparedTx | null = null;
const ref: RefResult = parseRef(location.search);

function gateOk(): boolean {
  return selfDeclarationOk($<HTMLInputElement>("not-us").checked, $<HTMLInputElement>("terms").checked);
}

function renderRef() {
  const el = $("ref-banner");
  el.classList.remove("bad");
  if (ref.kind === "direct") {
    el.textContent = "Direct launch: platform fees go 100 % to PLINTH. (No referral link used.)";
  } else if (ref.kind === "integrator") {
    el.textContent = `Referral: ${ref.integrator} receives 75 % of platform fees from this token, permanently. PLINTH receives 25 %.`;
  } else {
    el.classList.add("bad");
    el.textContent = `This referral link is invalid (${ref.reason}): "${ref.raw}". Launching is disabled. Remove ?ref= or ask for a correct link.`;
  }
}

function renderWallets() {
  for (const [boxId, stateId] of [["wallets", "wallet-state"], ["claim-wallets", "claim-wallet-state"]]) {
    const box = $(boxId);
    box.replaceChildren();
    const ws = solanaWallets();
    if (ws.length === 0) {
      box.textContent = "No Wallet Standard Solana wallet detected. Install or unlock one (e.g. Phantom, Solflare, Backpack).";
      continue;
    }
    for (const w of ws) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = `Connect ${w.name}`;
      b.onclick = async () => {
        try {
          conn = await connect(w);
          for (const id of ["wallet-state", "claim-wallet-state"]) $(id).textContent = `Connected: ${conn.account.address} (${w.name})`;
          const mw = $<HTMLInputElement>("my-wallet");
          if (!mw.value.trim()) {
            mw.value = conn.account.address;
            onMakeLink();
          }
          const ci = $<HTMLInputElement>("claim-integrator");
          if (!ci.value) ci.value = conn.account.address;
        } catch (e) {
          $(stateId).textContent = `Wallet connection failed: ${(e as Error).message}`;
        }
      };
      box.append(b);
    }
  }
}

function renderQuotes(filter = "") {
  const sel = $<HTMLSelectElement>("quote");
  const f = filter.trim().toLowerCase();
  const list = quotes
    .filter((q) => q.launchable !== false)
    .filter((q) => !f || q.quoteMint.toLowerCase().includes(f) || quoteLabel(q.quoteMint).toLowerCase().includes(f))
    .sort((a, b) => Number(!(a.quoteMint in KNOWN_QUOTES)) - Number(!(b.quoteMint in KNOWN_QUOTES)));
  sel.replaceChildren(
    ...list.slice(0, 300).map((q) => {
      const o = document.createElement("option");
      o.value = q.quoteMint;
      o.textContent = `${quoteLabel(q.quoteMint)}  ${q.quoteMint}`;
      return o;
    }),
  );
  if (sel.options.length) sel.selectedIndex = 0;
  $("quote-info").textContent = `${list.length} of ${quotes.length} launchable quotes (Raydium LaunchLab registry).`;
}

function selectedQuote(): QuoteInfo | undefined {
  const v = $<HTMLSelectElement>("quote").value;
  return quotes.find((q) => q.quoteMint === v);
}

function downloadMetadata() {
  const meta = {
    name: $<HTMLInputElement>("name").value,
    symbol: $<HTMLInputElement>("symbol").value,
    description: $<HTMLTextAreaElement>("description").value,
    image: $<HTMLInputElement>("image").value,
  };
  const blob = new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "metadata.json";
  a.click();
  URL.revokeObjectURL(a.href);
}

async function onBuild(ev: Event) {
  ev.preventDefault();
  prepared = null;
  $("review").classList.add("hidden");
  try {
    if (!gateOk()) throw new Error("Please confirm both declarations above first.");
    if (ref.kind === "invalid") throw new Error("Invalid referral link; launching is disabled.");
    if (!conn) throw new Error("Connect a wallet first.");
    const q = selectedQuote();
    if (!q) throw new Error("Choose a quote token.");
    const buyStr = $<HTMLInputElement>("initial-buy").value.trim();
    let initialBuy: { amountIn: string; slippageBps: number } | undefined;
    if (buyStr && buyStr !== "0") {
      if (q.decimals == null) throw new Error("Quote decimals unknown; initial buy unavailable for this quote.");
      const slip = Number($<HTMLInputElement>("slippage").value);
      if (!Number.isInteger(slip) || slip < 0 || slip > 5000) throw new Error("Slippage must be 0-5000 bps.");
      initialBuy = { amountIn: toAtomic(buyStr, q.decimals), slippageBps: slip };
    }
    status("Building transaction…");
    prepared = await api().prepareLaunch({
      creator: conn.account.address,
      integrator: ref.kind === "integrator" ? ref.integrator : undefined,
      name: $<HTMLInputElement>("name").value,
      symbol: $<HTMLInputElement>("symbol").value,
      uri: $<HTMLInputElement>("uri").value,
      quoteMint: q.quoteMint,
      initialBuy,
    });
    const r = prepared.response;
    $("review-body").textContent = JSON.stringify(
      {
        summary: r.summary,
        cost: r.cost,
        warnings: r.warnings,
        mint: prepared.mintKeypair?.publicKey.toBase58(),
        integrator: ref.kind === "integrator" ? ref.integrator : "none (100 % PLINTH)",
        transactions: prepared.txs.length,
        verifiedInstructions: prepared.policy.map((p) => p.matched),
        localChecks: {
          feePayerIsYou: prepared.report.feePayer === conn.account.address,
          programs: prepared.report.programs,
          platformConfigVerified: prepared.report.pdaChecked,
        },
      },
      null,
      2,
    );
    $("review").classList.remove("hidden");
    status("Review, then sign within about 60 seconds.");
  } catch (e) {
    status(`Error: ${(e as Error).message}`);
  }
}

let busy = false;

/** rpcUrl may be relative (e.g. "/rpc", the edge proxy on the same origin); web3.js needs an absolute URL. */
const rpcEndpoint = () => new URL(cfg.rpcUrl, location.href).toString();

/** Sign and send SDK-prepared txs in order (src/send.ts): fresh blockhash per tx, allowlist re-check, own-blockhash confirmation. */
async function signAndSend(prep: PreparedTx, say: (s: string) => void, noteId: string): Promise<string[]> {
  if (!conn) throw new Error("Connect a wallet first.");
  const c = conn;
  $(noteId).textContent = "";
  const r = await sendPrepared(prep, {
    rpc: new Connection(rpcEndpoint(), "confirmed"),
    signBytes: (b) => signTransactionBytes(c, b, cfg.chain),
    payer: c.account.address,
    status: say,
  });
  // Benign wallet edits (compute budget, Lighthouse guard assertions) -> small grey note only.
  const notes = r.walletDiffs.flatMap((d, i) => (d.kind === "benign" ? d.notes.map((n) => `tx ${i + 1}: ${n}`) : []));
  $(noteId).textContent = notes.length ? `Wallet adjustments (our instructions unchanged):\n${notes.join("\n")}` : "";
  say(r.signatures.map((s, i) => `Confirmed ${i + 1}/${r.signatures.length}: ${s}\n${cfg.explorer}${s}`).join("\n"));
  return r.signatures;
}

async function onSignSend() {
  if (busy) return;
  busy = true;
  try {
    if (!prepared || !conn) throw new Error("Build the transaction first.");
    if (!gateOk()) throw new Error("Please confirm both declarations above first.");
    // Every tx was matched instruction-by-instruction against the locally rebuilt list (SDK prepareLaunch).
    // A split launch is [register, launch]: send in order, confirm each, stop on the first failure.
    const p = prepared;
    await signAndSend(p, status, "wallet-note");
    status(`${$("status").textContent}\nToken mint: ${p.mintKeypair?.publicKey.toBase58()}`);
    prepared = null;
  } catch (e) {
    setMsg("status", errText(e), e instanceof WalletChangeRefused);
    if (e instanceof WalletChangeRefused) prepared = null;
  } finally {
    busy = false;
  }
}

// ---- #claim (not linked from the nav): permissionless claim_curve for one integrator ----
const claimStatus = (s: string) => setMsg("claim-status", s);
let claimPrepared: PreparedTx | null = null;

async function onClaimBuild() {
  claimPrepared = null;
  $("claim-review").classList.add("hidden");
  try {
    if (!gateOk()) throw new Error("Please confirm both declarations above first.");
    if (!conn) throw new Error("Connect a wallet first (it pays the network fee and any account rent).");
    const integ = $<HTMLInputElement>("claim-integrator").value.trim();
    const quote = $<HTMLInputElement>("claim-quote").value.trim() || WSOL;
    if (!isValidSolAddress(integ)) throw new Error("Integrator is not a valid Solana address.");
    if (!isValidSolAddress(quote)) throw new Error("Quote mint is not a valid Solana address.");
    claimStatus("Building claim…");
    claimPrepared = await api().prepareClaim({ payer: conn.account.address, integrator: integ, kind: "curve", quoteMint: quote });
    const r = claimPrepared.response;
    $("claim-body").textContent = JSON.stringify(
      { unclaimed: r.unclaimed, summary: r.summary, cost: r.cost, warnings: r.warnings, accounts: r.accounts, verifiedInstructions: claimPrepared.policy.map((p) => p.matched) },
      null,
      2,
    );
    $("claim-review").classList.remove("hidden");
    claimStatus("Review, then sign.");
  } catch (e) {
    claimStatus(`Error: ${(e as Error).message}`);
  }
}

async function onClaimSend() {
  if (busy) return;
  busy = true;
  try {
    if (!claimPrepared || !conn) throw new Error("Build the claim first.");
    if (!gateOk()) throw new Error("Please confirm both declarations above first.");
    await signAndSend(claimPrepared, claimStatus, "claim-wallet-note");
    claimPrepared = null;
  } catch (e) {
    setMsg("claim-status", errText(e), e instanceof WalletChangeRefused);
    if (e instanceof WalletChangeRefused) claimPrepared = null;
  } finally {
    busy = false;
  }
}

/** Referral generator (first screen): instant link from the typed or connected wallet. */
function onMakeLink() {
  const w = $<HTMLInputElement>("my-wallet").value.trim();
  const out = $<HTMLInputElement>("link-out");
  const copy = $<HTMLButtonElement>("copy-link");
  const msg = $("link-msg");
  out.value = "";
  copy.disabled = true;
  if (w === "") {
    msg.textContent = "";
    return;
  }
  if (!isValidSolAddress(w)) {
    msg.textContent = "That is not a valid Solana wallet address.";
    return;
  }
  out.value = buildRefLink(refLinkBase(cfg.siteUrl ?? null, location.href), w);
  copy.disabled = false;
  msg.textContent = "Share this link. Tokens launched through it pay 75 % of their platform fees to the address above.";
}

async function onCopyLink() {
  const out = $<HTMLInputElement>("link-out");
  if (!out.value) return;
  try {
    await navigator.clipboard.writeText(out.value);
    $("link-msg").textContent = "Copied.";
  } catch {
    out.select(); // clipboard API unavailable (e.g. http): leave it selected for Ctrl+C
    $("link-msg").textContent = "Press Ctrl+C (Cmd+C) to copy the selected link.";
  }
}

function renderTrust() {
  const setLink = (id: string, text: string | null, href: string | null) => {
    const a = $<HTMLAnchorElement>(id);
    a.textContent = text ?? "not configured";
    if (href) a.href = href;
  };
  setLink("trust-program", TRUST.programId, TRUST.programId ? explorerAddress(TRUST.programId) : null);
  setLink("trust-burn", TRUST.burnTx, explorerTx(TRUST.burnTx));
  setLink("trust-treasury", TRUST.treasury, TRUST.treasury ? explorerAddress(TRUST.treasury) : null);
  $("trust-authority").textContent = `${TRUST.upgradeAuthority} (burned; the program can never be changed)`;
  $("trust-hash").textContent = `${TRUST.soSha256} (${TRUST.soBytes.toLocaleString("en-US")} bytes)`;
}

function show(tab: "launch" | "claim") {
  $("launch").classList.toggle("hidden", tab !== "launch");
  $("claim").classList.toggle("hidden", tab !== "claim");
}

async function main() {
  cfg = await (await fetch("./config.json", { cache: "no-store" })).json();
  // Deployment constants come from @plinth-protocol/launch; config may override only for a local test deployment.
  if (cfg.apiBaseUrl) {
    const opts: ConstructorParameters<typeof PlinthClient>[0] = { baseUrl: cfg.apiBaseUrl };
    if (cfg.programId) opts.programId = cfg.programId;
    if (cfg.treasury) opts.treasury = cfg.treasury;
    client = new PlinthClient(opts);
  }
  renderTrust();
  renderRef();
  renderWallets();
  onWalletsChanged(renderWallets);
  $("tab-launch").onclick = () => show("launch");
  $("my-wallet").oninput = onMakeLink;
  $("copy-link").onclick = onCopyLink;
  $("make-meta").onclick = downloadMetadata;
  $("launch-form").onsubmit = onBuild;
  $("sign-send").onclick = onSignSend;
  $("claim-build").onclick = onClaimBuild;
  $("claim-send").onclick = onClaimSend;
  const route = () => show(location.hash === "#claim" ? "claim" : "launch");
  window.addEventListener("hashchange", route);
  route();
  $("quote-search").oninput = (e) => renderQuotes((e.target as HTMLInputElement).value);
  try {
    quotes = await api().quotes();
    renderQuotes();
  } catch (e) {
    $("quote-info").textContent = `Could not load quotes: ${(e as Error).message}`;
  }
}

main();
