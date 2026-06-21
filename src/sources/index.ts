import { Connection, PublicKey } from "@solana/web3.js";
import { EventEmitter } from "node:events";
import type { TokenCandidate } from "../core/types.js";
import { config } from "../core/config.js";

// Bilinen program adresleri
const PUMPFUN_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const RAYDIUM_AMM_V4 = new PublicKey("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
// PumpSwap: pump.fun'in kendi AMM'i. Bonding curve dolan token'lar artik
// Raydium'a degil buraya goc ediyor; yeni havuz = "CreatePool" instruction'i.
const PUMPSWAP_PROGRAM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");

// Quote (taban) mint'leri: yeni token bunlardan biri DEGILDIR.
const QUOTE_MINTS = new Set<string>([
  "So11111111111111111111111111111111111111112", // WSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

/**
 * Sinyal kaynaklarini logsSubscribe ile dinler ve yeni token adaylarini emit eder.
 *
 * Olay: "candidate" -> (c: TokenCandidate)
 *
 * NOT: logsSubscribe websocket gerektirir; public RPC genelde rate-limit yer.
 * Helius/QuickNode gibi bir saglayici sart (.env -> RPC_WS_URL).
 *
 * NOT: Burada log'dan "yeni havuz/launch oldu" sinyalini yakaliyoruz; tam mint
 * adresini cikarmak icin ilgili transaction'in parse edilmesi gerekir (getParsedTransaction).
 * Asagida parseMintFromSignature stub'i o isi yapacak yere isaret ediyor.
 */
export class SourceManager extends EventEmitter {
  private subIds: number[] = [];

  constructor(private conn: Connection) {
    super();
  }

  async start(): Promise<void> {
    const active: string[] = [];
    if (config.enableRaydiumSource) {
      await this.subscribeRaydium();
      active.push("Raydium AMM v4");
    }
    if (config.enablePumpfunSource) {
      await this.subscribePumpFun();
      active.push("pump.fun (bonding-curve, Jupiter'da islem GORMEZ)");
    }
    if (config.enablePumpswapSource) {
      await this.subscribePumpSwap();
      active.push("PumpSwap (pump.fun mezunlari)");
    }
    console.log(`Sinyal kaynaklari dinleniyor: ${active.join(", ") || "(hicbiri!)"}`);
  }

  private async subscribePumpFun(): Promise<void> {
    const id = this.conn.onLogs(
      PUMPFUN_PROGRAM,
      async (log) => {
        if (log.err) return;
        // pump.fun yeni token olusturma instruction'i "Create" log'u uretir.
        const isCreate = log.logs.some((l) => l.includes("Instruction: Create"));
        if (!isCreate) return;
        const parsed = await this.parseMintFromSignature(log.signature, "pumpfun");
        if (parsed) {
          this.emit("candidate", {
            ...parsed,
            source: "pumpfun",
            detectedAt: Date.now(),
          } satisfies TokenCandidate);
        }
      },
      "confirmed"
    );
    this.subIds.push(id);
  }

  private async subscribePumpSwap(): Promise<void> {
    const id = this.conn.onLogs(
      PUMPSWAP_PROGRAM,
      async (log) => {
        if (log.err) return;
        // Bonding curve dolunca migrasyon "CreatePool" instruction'i uretir.
        const isCreate = log.logs.some((l) => l.includes("Instruction: CreatePool"));
        if (!isCreate) return;
        const parsed = await this.parseMintFromSignature(log.signature, "pumpswap");
        if (parsed) {
          this.emit("candidate", {
            ...parsed,
            source: "pumpswap",
            detectedAt: Date.now(),
          } satisfies TokenCandidate);
        }
      },
      "confirmed"
    );
    this.subIds.push(id);
  }

  private async subscribeRaydium(): Promise<void> {
    const id = this.conn.onLogs(
      RAYDIUM_AMM_V4,
      async (log) => {
        if (log.err) return;
        // Raydium'da yeni havuz "initialize2" instruction'i ile acilir.
        const isInit = log.logs.some((l) => l.includes("initialize2"));
        if (!isInit) return;
        const parsed = await this.parseMintFromSignature(log.signature, "raydium");
        if (parsed) {
          this.emit("candidate", {
            ...parsed,
            source: "raydium",
            detectedAt: Date.now(),
          } satisfies TokenCandidate);
        }
      },
      "confirmed"
    );
    this.subIds.push(id);
  }

  /**
   * Transaction'i cekip yeni token mint'ini VE havuzun gercek SOL likiditesini
   * cikarir. Mint heuristigi: token bakiyelerinde gecen, quote (WSOL/USDC/USDT)
   * olmayan ilk mint. Likidite: islem SONRASI en buyuk WSOL bakiyesi = havuzun
   * WSOL kasasi; adresi de saklanir ki alimdan once "likidite hala yerinde mi"
   * diye yeniden kontrol edilebilsin (rug filtresi bunun uzerine kurulu).
   */
  private async parseMintFromSignature(
    signature: string,
    _source: "pumpfun" | "raydium" | "pumpswap"
  ): Promise<Pick<TokenCandidate, "mint" | "liquiditySol" | "poolWsolVault"> | null> {
    const tx = await this.fetchTxWithRetry(signature);
    if (!tx?.meta) return null;

    const post = tx.meta.postTokenBalances ?? [];
    const balances = [...post, ...(tx.meta.preTokenBalances ?? [])];
    let mint: string | null = null;
    for (const b of balances) {
      if (b.mint && !QUOTE_MINTS.has(b.mint)) {
        mint = b.mint;
        break;
      }
    }
    if (!mint) return null;

    // Havuzun WSOL kasasi: islem sonrasi en buyuk WSOL bakiyeli hesap.
    const WSOL = "So11111111111111111111111111111111111111112";
    let liquiditySol: number | undefined;
    let poolWsolVault: string | undefined;
    const keys = tx.transaction.message.accountKeys;
    for (const b of post) {
      if (b.mint !== WSOL) continue;
      const ui = b.uiTokenAmount?.uiAmount ?? 0;
      if (liquiditySol === undefined || ui > liquiditySol) {
        liquiditySol = ui;
        poolWsolVault = keys[b.accountIndex]?.pubkey.toBase58();
      }
    }
    return { mint, liquiditySol, poolWsolVault };
  }

  /** Yeni islem RPC'de hemen gorunmeyebilir; kisa bir retry ile cekeriz. */
  private async fetchTxWithRetry(signature: string, attempts = 3) {
    for (let i = 0; i < attempts; i++) {
      const tx = await this.conn.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
      if (tx) return tx;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
    return null;
  }

  async stop(): Promise<void> {
    for (const id of this.subIds) {
      try {
        await this.conn.removeOnLogsListener(id);
      } catch {
        /* ignore */
      }
    }
    this.subIds = [];
  }
}
