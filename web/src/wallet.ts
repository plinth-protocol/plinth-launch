// Wallet Standard (https://github.com/wallet-standard/wallet-standard) discovery,
// connect, and signTransaction. The page never sees key material: the wallet
// receives serialized bytes and returns them signed.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

const CONNECT = "standard:connect";
const SIGN_TX = "solana:signTransaction";

export interface Connected {
  wallet: Wallet;
  account: WalletAccount;
}

export function solanaWallets(): Wallet[] {
  return getWallets()
    .get()
    .filter((w) => CONNECT in w.features && SIGN_TX in w.features && w.chains.some((c) => c.startsWith("solana:")));
}

export function onWalletsChanged(cb: () => void): () => void {
  const api = getWallets();
  const off1 = api.on("register", cb);
  const off2 = api.on("unregister", cb);
  return () => {
    off1();
    off2();
  };
}

export async function connect(wallet: Wallet): Promise<Connected> {
  const feat = wallet.features[CONNECT] as { connect: () => Promise<{ accounts: readonly WalletAccount[] }> };
  const { accounts } = await feat.connect();
  const account = accounts[0] ?? wallet.accounts[0];
  if (!account) throw new Error("wallet returned no account");
  return { wallet, account };
}

export async function signTransactionBytes(c: Connected, tx: Uint8Array, chain: string): Promise<Uint8Array> {
  const feat = c.wallet.features[SIGN_TX] as {
    signTransaction: (
      ...inputs: Array<{ account: WalletAccount; transaction: Uint8Array; chain?: string }>
    ) => Promise<ReadonlyArray<{ signedTransaction: Uint8Array }>>;
  };
  const [out] = await feat.signTransaction({ account: c.account, transaction: tx, chain });
  return out.signedTransaction;
}
