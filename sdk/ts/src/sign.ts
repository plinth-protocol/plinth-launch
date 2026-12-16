import { Keypair, PublicKey, VersionedMessage, VersionedTransaction } from "@solana/web3.js";

/**
 * A caller-held signer. The SDK never asks for, stores, or transmits key material:
 * - a wallet adapter / wallet-standard wrapper exposing signTransaction, or
 * - a web3.js Keypair living in the caller's own process.
 */
export type Signer =
  | { publicKey: PublicKey; signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction> }
  | Keypair;

export interface SendConnection {
  sendRawTransaction(raw: Uint8Array, opts?: { skipPreflight?: boolean; maxRetries?: number }): Promise<string>;
}

function isKeypair(s: Signer): s is Keypair {
  return s instanceof Keypair || (!("signTransaction" in s) && "secretKey" in s);
}

/**
 * Wallet signs first (some wallets rewrite the message, e.g. by adding guard
 * instructions), then local extra signers such as the freshly generated mint.
 */
export async function signTx(
  tx: VersionedTransaction,
  signer: Signer,
  extraSigners: Keypair[] = [],
): Promise<VersionedTransaction> {
  let out: VersionedTransaction;
  if (isKeypair(signer)) {
    tx.sign([signer]);
    out = tx;
  } else {
    out = await signer.signTransaction(tx);
  }
  if (extraSigners.length) out.sign(extraSigners);
  const payer = out.message.staticAccountKeys[0];
  if (!payer.equals(signer.publicKey)) throw new Error("signer is not the transaction fee payer");
  return out;
}

export async function sendSigned(tx: VersionedTransaction, connection: SendConnection): Promise<string> {
  const n = tx.message.header.numRequiredSignatures;
  for (let i = 0; i < n; i++) {
    if (tx.signatures[i].every((b) => b === 0)) {
      throw new Error(`missing signature for ${tx.message.staticAccountKeys[i].toBase58()}`);
    }
  }
  return connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
}

// ---- v1.0.1: blockhash refresh for multi-tx sequences ----

function shortvecLen(n: number): number {
  return n < 0x80 ? 1 : n < 0x4000 ? 2 : 3;
}

/** Byte offset of recentBlockhash inside a serialized message (legacy or v0). */
export function blockhashOffset(tx: VersionedTransaction): number {
  const m = tx.message;
  const n = m.staticAccountKeys.length;
  return (m.version === "legacy" ? 0 : 1) + 3 + shortvecLen(n) + 32 * n;
}

/**
 * Returns a copy of `tx` whose message differs ONLY in recentBlockhash (signatures cleared).
 * Proven byte-wise: the two serialized messages must be identical outside the 32-byte
 * blockhash window, so the instruction-level allowlist result (matchTemplates/verifyTx,
 * which never read the blockhash) is unchanged. Throws if anything else would change.
 */
export function withFreshBlockhash(tx: VersionedTransaction, blockhash: string): VersionedTransaction {
  const before = tx.message.serialize();
  const msg = VersionedMessage.deserialize(before);
  msg.recentBlockhash = new PublicKey(blockhash).toBase58(); // validates base58 / 32 bytes
  const after = msg.serialize();
  const off = blockhashOffset(tx);
  if (after.length !== before.length) throw new Error("blockhash refresh changed the message length; refused");
  for (let i = 0; i < before.length; i++) {
    if ((i < off || i >= off + 32) && before[i] !== after[i]) throw new Error(`blockhash refresh changed message byte ${i}; refused`);
  }
  if (Buffer.from(after.subarray(off, off + 32)).compare(new PublicKey(blockhash).toBuffer()) !== 0) throw new Error("blockhash not at the expected offset; refused");
  return new VersionedTransaction(msg);
}
