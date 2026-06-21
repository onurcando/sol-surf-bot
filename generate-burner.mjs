// Yeni burner keypair uretir, secret'i DOGRUDAN .env'e yazar (ekrana BASMAZ),
// sadece yeni public adresi gosterir. Eski (yanmis) key'in yerine gecer.
import { readFileSync, writeFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const envPath = new URL("./.env", import.meta.url);
const kp = Keypair.generate();
const secretB58 = bs58.encode(kp.secretKey);

let env = readFileSync(envPath, "utf8");
if (/^WALLET_PRIVATE_KEY_BASE58=.*$/m.test(env)) {
  env = env.replace(/^WALLET_PRIVATE_KEY_BASE58=.*$/m, `WALLET_PRIVATE_KEY_BASE58=${secretB58}`);
} else {
  env += `\nWALLET_PRIVATE_KEY_BASE58=${secretB58}\n`;
}
writeFileSync(envPath, env);

console.log("Yeni burner cuzdan olusturuldu ve .env'e yazildi.");
console.log("Private key EKRANA BASILMADI; sadece .env icinde duruyor.");
console.log("------------------------------------------------------------");
console.log("YENI PUBLIC ADRES (SOL'u BUNA gonder):");
console.log("  " + kp.publicKey.toBase58());
console.log("------------------------------------------------------------");
