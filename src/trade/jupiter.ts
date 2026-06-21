import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import { config } from "../core/config.js";

// Jupiter v6 (quote-api.jup.ag) deprecated; yeni ucretsiz uc: lite-api.jup.ag
const JUP_QUOTE = "https://lite-api.jup.ag/swap/v1/quote";
const JUP_SWAP = "https://lite-api.jup.ag/swap/v1/swap";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const LAMPORTS_PER_SOL = 1e9;

interface QuoteResponse {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  routePlan: unknown[];
  [k: string]: unknown;
}

export interface SwapOutcome {
  dryRun: boolean;
  signature?: string;
  inAmount: number;   // ui amount
  outAmount: number;  // ui amount (token miktari alimda; SOL satimda)
  priceImpactPct: number;
}

/**
 * SOL -> token alim. amountSol kadar SOL ile mint satin alir.
 * Cok taze havuzlarda (PumpSwap CreatePool'dan saniyeler sonra) hesaplar henuz
 * RPC'de cozumlenemeyip "unknown account / simulation failed" verebiliyor;
 * birkac saniye sonra ayni islem gecer. Bu yuzden taze teklifle 3 deneme yapilir.
 */
export async function buyToken(
  conn: Connection,
  wallet: Keypair,
  mint: string,
  amountSol: number
): Promise<SwapOutcome> {
  const lamports = Math.floor(amountSol * LAMPORTS_PER_SOL);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const quote = await getQuote(WSOL_MINT, mint, lamports);
    const outTokens = Number(quote.outAmount); // raw; decimals'i cagiran tarafta cozulebilir
    if (config.dryRun) {
      return dryOutcome(quote, amountSol, outTokens);
    }
    try {
      const sig = await executeSwap(conn, wallet, quote);
      return {
        dryRun: false,
        signature: sig,
        inAmount: amountSol,
        outAmount: outTokens,
        priceImpactPct: Number(quote.priceImpactPct) * 100, // Jupiter kesir doner -> %
      };
    } catch (e) {
      lastErr = e;
      if (attempt < 3) {
        console.warn(`[jup] alim denemesi ${attempt} olmadi (havuz cok taze olabilir), 2.5sn sonra tekrar`);
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Satis YAPMADAN guncel cikis degerini sorar (SOL ui amount).
 * Pozisyon izleme SADECE bunu kullanmali; sellToken canli modda GERCEK satar.
 * Rota kaybolduysa (likidite cekildi -> rug) null doner.
 */
export async function quoteSellValue(
  mint: string,
  tokenRawAmount: number
): Promise<number | null> {
  try {
    const q = await getQuote(mint, WSOL_MINT, Math.floor(tokenRawAmount));
    return Number(q.outAmount) / LAMPORTS_PER_SOL;
  } catch (e) {
    if (String((e as Error).message).includes("NO_ROUTES")) return null;
    throw e;
  }
}

/**
 * token -> SOL satim. tokenRawAmount kadar token'i SOL'a cevirir.
 * pump token'larinda fiyat saniyeler icinde slippage payini astigi icin
 * normal slippage tutmazsa kademeli yukseltip tekrar dener (cikis = oncelik).
 */
export async function sellToken(
  conn: Connection,
  wallet: Keypair,
  mint: string,
  tokenRawAmount: number
): Promise<SwapOutcome> {
  // Alim teklifindeki miktar ile cuzdana gercekte gecen miktar farkli olabilir
  // (token-2022 transfer fee vb.). Satisi her zaman ZINCIRDEKI bakiyeyle yap.
  let sellRaw = Math.floor(tokenRawAmount);
  if (!config.dryRun) {
    const actual = await getActualRawBalance(conn, wallet.publicKey, mint);
    if (actual <= 0) {
      throw new Error("zincirde token bakiyesi yok (pozisyon zaten kapanmis olabilir)");
    }
    sellRaw = Math.min(sellRaw, actual);
  }
  const ladder = [...new Set([config.slippageBps, 1500, 5000, 9000])].sort((a, b) => a - b);
  let lastErr: unknown;
  for (const bps of ladder) {
    const quote = await getQuote(mint, WSOL_MINT, sellRaw, bps);
    const outSol = Number(quote.outAmount) / LAMPORTS_PER_SOL;
    if (config.dryRun) {
      return dryOutcome(quote, tokenRawAmount, outSol);
    }
    try {
      const sig = await executeSwap(conn, wallet, quote);
      // Bosalan token hesabini kapat: ~0.002 SOL kira her islemde geri doner.
      // Basarisiz olursa satisi etkilemesin; kira sonradan da toplanabilir.
      closeEmptyTokenAccounts(conn, wallet, mint).catch(() => {});
      return {
        dryRun: false,
        signature: sig,
        inAmount: tokenRawAmount,
        outAmount: outSol,
        priceImpactPct: Number(quote.priceImpactPct) * 100, // Jupiter kesir doner -> %
      };
    } catch (e) {
      lastErr = e;
      console.warn(`[jup] satis %${bps / 100} slippage ile tutmadi, yukseltiliyor`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function closeEmptyTokenAccounts(
  conn: Connection,
  wallet: Keypair,
  mint: string
): Promise<void> {
  const accs = await conn.getParsedTokenAccountsByOwner(wallet.publicKey, {
    mint: new PublicKey(mint),
  });
  const tx = new Transaction();
  for (const a of accs.value) {
    if (Number(a.account.data.parsed.info.tokenAmount.amount) !== 0) continue;
    tx.add(
      new TransactionInstruction({
        programId: a.account.owner, // hesabin sahibi olan token programi (SPL veya 2022)
        keys: [
          { pubkey: a.pubkey, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([9]), // CloseAccount
      })
    );
  }
  if (tx.instructions.length === 0) return;
  const sig = await conn.sendTransaction(tx, [wallet]);
  await conn.confirmTransaction(sig, "confirmed");
}

/** Cuzdandaki gercek raw token bakiyesi (SPL + token-2022, mint filtresiyle). */
async function getActualRawBalance(
  conn: Connection,
  owner: PublicKey,
  mint: string
): Promise<number> {
  const accs = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  let total = 0;
  for (const a of accs.value) {
    total += Number(a.account.data.parsed.info.tokenAmount.amount);
  }
  return total;
}

export interface Tradability {
  tradable: boolean;
  reason: string;
  roundTripRetainedPct: number; // 100 = kayipsiz; dusukse honeypot/agir vergi/illikit
  buyImpactPct: number;
  sellImpactPct: number;
}

/**
 * Honeypot + likidite proxy'si: amountSol ile al, ciktiyi geri sat (TEKLIF
 * bazinda, zincire DOKUNMAZ). Satis route'u yoksa veya round-trip cok kayipliysa
 * token sagliksizdir. Bu, pump.fun-pre-graduation (Jupiter'da route yok) ve
 * honeypot/agir-vergi token'lari da otomatik eler.
 */
export async function checkTradability(mint: string, amountSol: number): Promise<Tradability> {
  const lamports = Math.floor(amountSol * LAMPORTS_PER_SOL);
  let buy: QuoteResponse;
  try {
    buy = await getQuote(WSOL_MINT, mint, lamports);
  } catch {
    return zeroTrad("alis route'u yok (Jupiter'da likidite yok / henuz listelenmemis)");
  }
  const tokenOut = Number(buy.outAmount);
  if (!tokenOut || tokenOut <= 0) return zeroTrad("alis ciktisi sifir");

  let sell: QuoteResponse;
  try {
    sell = await getQuote(mint, WSOL_MINT, tokenOut);
  } catch {
    return zeroTrad("satis route'u yok -> HONEYPOT suphesi (aliniyor, satilamiyor)");
  }
  const solBack = Number(sell.outAmount);
  const retained = (solBack / lamports) * 100;

  return {
    tradable: true,
    reason: "alinabilir ve satilabilir",
    roundTripRetainedPct: retained,
    buyImpactPct: Number(buy.priceImpactPct) * 100,
    sellImpactPct: Number(sell.priceImpactPct) * 100,
  };
}

function zeroTrad(reason: string): Tradability {
  return { tradable: false, reason, roundTripRetainedPct: 0, buyImpactPct: 0, sellImpactPct: 0 };
}

// lite-api ucretsiz katmani ~1 istek/sn kaldiriyor. Tum Jupiter cagrilari tek
// kuyruktan, araliklı gider; 429 gelirse artan bekleme ile yeniden denenir.
// Aksi halde pozisyon izleme 429 yagmuruna doner ve CIKISLAR kilitlenir
// (2026-06-10'da yasandi: 3 pozisyon 180sn siniri asip takili kaldi).
const JUP_MIN_SPACING_MS = 1300;
let jupNextSlot = 0;
async function jupFetch(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const now = Date.now();
    const wait = Math.max(0, jupNextSlot - now);
    jupNextSlot = now + wait + JUP_MIN_SPACING_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const res = await fetch(url, init);
    if (res.status !== 429) return res;
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  throw new Error("Jupiter 429: rate limit, 4 deneme tukendi");
}

async function getQuote(
  inputMint: string,
  outputMint: string,
  amount: number,
  slippageBps: number = config.slippageBps
): Promise<QuoteResponse> {
  const url =
    `${JUP_QUOTE}?inputMint=${inputMint}&outputMint=${outputMint}` +
    `&amount=${amount}&slippageBps=${slippageBps}`;
  const res = await jupFetch(url);
  if (!res.ok) {
    throw new Error(`Jupiter quote hatasi ${res.status}: ${await res.text()}`);
  }
  const q = (await res.json()) as QuoteResponse;
  if (config.debugJupiter) {
    console.log(
      `[jup] ${inputMint.slice(0, 4)}->${outputMint.slice(0, 4)} ` +
        `in=${q.inAmount} out=${q.outAmount} rawImpact=${q.priceImpactPct}`
    );
  }
  return q;
}

async function executeSwap(
  conn: Connection,
  wallet: Keypair,
  quote: QuoteResponse
): Promise<string> {
  const res = await jupFetch(JUP_SWAP, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: "auto",
    }),
  });
  if (!res.ok) {
    throw new Error(`Jupiter swap hatasi ${res.status}: ${await res.text()}`);
  }
  const { swapTransaction } = (await res.json()) as { swapTransaction: string };
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
  tx.sign([wallet]);
  const sig = await conn.sendTransaction(tx, { maxRetries: 3 });
  const conf = await conn.confirmTransaction(sig, "confirmed");
  // confirmTransaction islem zincirde HATA verse de resolve olur; err'i kontrol
  // etmezsek basarisiz satisi "satildi" sanip pozisyonu acik unutuyoruz.
  if (conf.value.err) {
    throw new Error(`islem zincirde basarisiz: ${JSON.stringify(conf.value.err)} sig=${sig}`);
  }
  return sig;
}

function dryOutcome(quote: QuoteResponse, inAmt: number, outAmt: number): SwapOutcome {
  return {
    dryRun: true,
    inAmount: inAmt,
    outAmount: outAmt,
    priceImpactPct: Number(quote.priceImpactPct) * 100, // Jupiter kesir doner -> %
  };
}
