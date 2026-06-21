import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import dotenv from "dotenv";
dotenv.config();
const conn = new Connection(process.env.RPC_HTTP_URL, "confirmed");
const w = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY_BASE58));
process.stdout.write(String((await conn.getBalance(w.publicKey)) / 1e9));
