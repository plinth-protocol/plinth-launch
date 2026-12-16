// Quote mint risk classification: separates mints for which plinth_split claim_curve/claim_lp would fail or the split would drift.
// Basis: spl-token-2022 ExtensionType numbers and extension layouts (token-2022 interface source), base mint layout of 82 B (COption tag u32 LE).
// level: "ok" | "warn" (launch allowed, with a warning) | "block" (excluded from the list and from launches)
import type { AccountInfo } from "./rpc.ts";

export const TOKENKEG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const EXT: Record<number, string> = {
  1: "TransferFeeConfig", 3: "MintCloseAuthority", 4: "ConfidentialTransferMint", 6: "DefaultAccountState",
  9: "NonTransferable", 10: "InterestBearingConfig", 12: "PermanentDelegate", 14: "TransferHook",
  16: "ConfidentialTransferFeeConfig", 18: "MetadataPointer", 19: "TokenMetadata", 20: "GroupPointer", 21: "TokenGroup",
  22: "GroupMemberPointer", 23: "TokenGroupMember", 24: "ConfidentialMintBurn", 25: "ScaledUiAmount", 26: "Pausable",
};
// Account extension sizes that a mint extension pulls in when an ATA is created (including the 4 B TLV header). ImmutableOwner (4 B) is always added to an ATA.
const ACCOUNT_EXT_BYTES: Record<string, number> = {
  TransferFeeConfig: 4 + 8,   // TransferFeeAmount
  NonTransferable: 4 + 0,     // NonTransferableAccount
  TransferHook: 4 + 1,        // TransferHookAccount
  Pausable: 4 + 0,            // PausableAccount
};
const CPMM_OK = new Set(["MetadataPointer", "TokenMetadata", "TransferFeeConfig", "InterestBearingConfig"]);
const zero = (b: Buffer) => b.every((x) => x === 0);
const pk = (b: Buffer) => (zero(b) ? null : b58(b));

export type MintRisk = {
  tokenProgram: string | null; decimals: number | null; freezeAuthority: string | null; mintAuthority: string | null;
  extensions: { type: number; name: string; detail?: Record<string, unknown> }[];
  level: "ok" | "warn" | "block"; block: string[]; warn: string[];
  /** ATA size of this mint in bytes, for rent estimates. */
  ataSize: number;
  /** Size of the PDA token accounts LaunchLab creates (pool quote vault, platform/creator fee vaults). Calibrated by local measurement. */
  vaultSize: number;
};

export function classifyMint(a: AccountInfo): MintRisk {
  const r: MintRisk = { tokenProgram: a ? a.owner : null, decimals: null, freezeAuthority: null, mintAuthority: null, extensions: [], level: "ok", block: [], warn: [], ataSize: 165, vaultSize: 165 };
  if (!a) { r.block.push("MINT_MISSING: mint account not found"); r.level = "block"; return r; }
  if (a.owner !== TOKENKEG && a.owner !== TOKEN22) { r.block.push("NOT_TOKEN_PROGRAM: mint owner is not a token program"); r.level = "block"; return r; }
  const d = a.data;
  if (d.length < 82) { r.block.push("BAD_MINT: shorter than 82 B"); r.level = "block"; return r; }
  r.decimals = d[44];
  if (d.readUInt32LE(0) === 1) r.mintAuthority = b58(d.subarray(4, 36));
  if (d.readUInt32LE(46) === 1) r.freezeAuthority = b58(d.subarray(50, 82));
  if (r.freezeAuthority) r.warn.push("FREEZE_AUTHORITY: if the issuer freezes a recipient ATA, that share goes to its owed account (v0.2); if it freezes the vault ATA, settlement of that quote stops until it is thawed");
  if (a.owner === TOKEN22) {
    r.ataSize = 165 + 1 + 4; // account type + ImmutableOwner
    r.warn.push("RECIPIENT_MEMO_TRANSFER: if a Token-2022 recipient ATA requires incoming transfer memos, v0.2 pays after a Memo CPI (the settlement tx needs the Memo account; the API adds it)");
    if (d.length > 165) {
      if (d[165] !== 1) { r.block.push(`BAD_ACCOUNT_TYPE: ${d[165]}`); }
      let o = 166;
      while (o + 4 <= d.length) {
        const t = d.readUInt16LE(o), len = d.readUInt16LE(o + 2);
        const v = d.subarray(o + 4, o + 4 + len);
        o += 4 + len;
        if (t === 0) break; // Uninitialized (empty tail)
        const name = EXT[t] ?? `Unknown(${t})`;
        const e: MintRisk["extensions"][number] = { type: t, name };
        r.ataSize += ACCOUNT_EXT_BYTES[name] ?? 0;
        switch (name) {
          case "TransferFeeConfig": {
            const cfgAuth = pk(v.subarray(0, 32));
            const olderBps = v.readUInt16LE(72 + 16), newerBps = v.readUInt16LE(90 + 16);
            const olderMax = v.readBigUInt64LE(72 + 8), newerMax = v.readBigUInt64LE(90 + 8), newerEpoch = v.readBigUInt64LE(90);
            e.detail = { configAuthority: cfgAuth, olderBps, newerBps, olderMax: String(olderMax), newerMax: String(newerMax), newerEpoch: String(newerEpoch) };
            if (olderBps > 0 || newerBps > 0) r.block.push(`TRANSFER_FEE: transfer fee ${olderBps}/${newerBps} bp -> recipients get less than their split (the maximum-fee cap skews the 75/25 ratio) and vault accounting drifts`);
            else if (cfgAuth) r.warn.push("TRANSFER_FEE_AUTHORITY: the fee is 0 now, but the authority can raise it later");
            break;
          }
          case "NonTransferable": r.block.push("NON_TRANSFERABLE: not transferable -> claim payout fails"); break;
          case "TransferHook": {
            const auth = pk(v.subarray(0, 32)), prog = pk(v.subarray(32, 64));
            e.detail = { authority: auth, programId: prog };
            if (prog) r.block.push(`TRANSFER_HOOK: hook program ${prog} -> TransferChecked needs extra accounts that the plinth_split CPI does not pass -> claim fails`);
            else if (auth) r.warn.push("TRANSFER_HOOK_AUTHORITY: no hook now; if the authority enables a hook later, claims stop");
            break;
          }
          case "DefaultAccountState": {
            e.detail = { state: v[0] };
            if (v[0] === 2) r.block.push("DEFAULT_FROZEN: new ATAs are created frozen -> transfers to vault and recipient ATAs fail");
            else if (r.freezeAuthority) r.warn.push("DEFAULT_STATE_CHANGEABLE: the freeze authority can change the default state to Frozen");
            break;
          }
          case "PermanentDelegate": {
            const del = pk(v.subarray(0, 32));
            e.detail = { delegate: del };
            if (del) r.warn.push(`PERMANENT_DELEGATE: ${del} can move or burn the unclaimed balance in the vault ATA at any time`);
            break;
          }
          case "Pausable": {
            const auth = pk(v.subarray(0, 32)), paused = v[32] === 1;
            e.detail = { authority: auth, paused };
            if (paused) r.block.push("PAUSED: currently paused -> every transfer fails");
            else r.warn.push("PAUSABLE: while the authority keeps it paused, claims fail (they work again after unpausing)");
            break;
          }
          case "MintCloseAuthority": case "ConfidentialTransferMint": case "ConfidentialTransferFeeConfig": case "MetadataPointer":
          case "TokenMetadata": case "GroupPointer": case "TokenGroup": case "GroupMemberPointer": case "TokenGroupMember":
          case "InterestBearingConfig": case "ScaledUiAmount": case "ConfidentialMintBurn":
            break; // no effect on atomic-unit transfers or the split (UI display, metadata and confidential transfers do not affect a plain TransferChecked)
          default:
            r.block.push(`UNKNOWN_EXTENSION: unknown extension type ${t} (excluded to be safe)`);
        }
        r.extensions.push(e);
      }
    }
  }
  // [measured 2026-12-16] LaunchLab PDA token accounts have no ImmutableOwner: xStocks quote vault 175 B = ATA 179 B - 4
  // [measured 2026-12-16, mainnet CPMM clone] Graduation = CPMM pool creation. CPMM accepts only some Token-2022 extensions (NotSupportMint 6007).
  //   metadata only (MetadataPointer, TokenMetadata) -> graduation succeeds / +TransferHook (authority only) -> fails / xStocks combination -> fails.
  //   TransferFeeConfig and InterestBearingConfig are reported to be on the CPMM allowlist [unverified] (transfer fees are already blocked above).
  if (a.owner === TOKEN22) {
    const notOk = r.extensions.filter((e) => !CPMM_OK.has(e.name)).map((e) => e.name);
    if (notOk.length) r.block.push(`CPMM_UNSUPPORTED: CPMM does not accept extensions ${notOk.join(",")}, so graduation (CPMM pool creation) fails -> after the curve completes the pool stalls and buyers' quote can stay locked in the curve`);
  }
  // with no account extension at all: 165 B (no account-type byte either).
  r.vaultSize = a.owner === TOKEN22 && r.ataSize > 170 ? r.ataSize - 4 : 165;
  r.level = r.block.length ? "block" : r.warn.length ? "warn" : "ok";
  return r;
}

const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(b: Buffer): string {
  let x = BigInt("0x" + (b.toString("hex") || "0")); let s = "";
  while (x > 0n) { s = A[Number(x % 58n)] + s; x /= 58n; }
  for (const c of b) { if (c === 0) s = "1" + s; else break; }
  return s;
}
