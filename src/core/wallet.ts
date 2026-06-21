import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { config } from "./config.js";

/**
 * Private key SADECE process.env'den okunur ve hicbir yere loglanmaz.
 * Ana cuzdanini degil, burner cuzdan kullan.
 */
export function loadWallet(): Keypair {
  const raw = process.env.WALLET_PRIVATE_KEY_BASE58?.trim();
  if (!raw) {
    throw new Error(
      "WALLET_PRIVATE_KEY_BASE58 bos. .env dosyana burner cuzdaninin base58 private key'ini ekle."
    );
  }
  let kp: Keypair;
  try {
    kp = Keypair.fromSecretKey(bs58.decode(raw));
  } catch {
    throw new Error("WALLET_PRIVATE_KEY_BASE58 cozulemedi. Gecerli bir base58 secret key mi?");
  }
  // Sadece public adresi gosteririz; secret asla loglanmaz.
  console.log(`Cuzdan yuklendi: ${kp.publicKey.toBase58()}`);
  return kp;
}

export function makeConnection(): Connection {
  return new Connection(config.rpc.http, {
    commitment: "confirmed",
    wsEndpoint: config.rpc.ws,
  });
}

export async function getSolBalance(conn: Connection, pubkey: PublicKey): Promise<number> {
  const lamports = await conn.getBalance(pubkey);
  return lamports / 1e9;
}
