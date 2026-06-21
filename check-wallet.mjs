// Tek seferlik dogrulama: private key'i ASLA yazdirmaz.
// Sadece public adres, secret byte uzunlugu ve SOL bakiyesini gosterir.
import "dotenv/config";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

const raw = process.env.WALLET_PRIVATE_KEY_BASE58?.trim();
if (!raw) {
  console.error("HATA: WALLET_PRIVATE_KEY_BASE58 bos.");
  process.exit(1);
}

let kp;
try {
  const bytes = bs58.decode(raw);
  console.log(`secret byte uzunlugu : ${bytes.length} (beklenen: 64)`);
  if (bytes.length !== 64) {
    console.error("UYARI: 64 byte degil. Phantom 'Show Private Key' base58'i 64 byte olmali.");
  }
  kp = Keypair.fromSecretKey(bytes);
} catch (e) {
  console.error("HATA: base58 cozulMEDI veya gecersiz keypair:", e.message);
  process.exit(1);
}

console.log(`public adres         : ${kp.publicKey.toBase58()}`);

const httpUrl = process.env.RPC_HTTP_URL;
if (httpUrl) {
  try {
    const conn = new Connection(httpUrl, "confirmed");
    const lamports = await conn.getBalance(new PublicKey(kp.publicKey));
    console.log(`SOL bakiye           : ${(lamports / 1e9).toFixed(6)} SOL`);
  } catch (e) {
    console.error("RPC bakiye sorgusu basarisiz:", e.message);
  }
}
console.log("OK: keypair gecerli.");
