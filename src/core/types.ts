/** Bir sinyal kaynagindan (pump.fun, raydium, ...) gelen ham token adayi. */
export interface TokenCandidate {
  mint: string;            // token mint adresi
  source: "pumpfun" | "raydium" | "orca" | "pumpswap";
  poolAddress?: string;    // varsa likidite havuzu adresi
  detectedAt: number;      // epoch ms
  liquiditySol?: number;   // tespit anindaki GERCEK havuz likiditesi (SOL)
  poolWsolVault?: string;  // havuzun WSOL kasasi; likidite yeniden-kontrolu icin
}

/** Guvenlik/likidite filtrelerinden gecmis, alima uygun aday. */
export interface VettedCandidate extends TokenCandidate {
  liquiditySol: number;
  holders: number;
  top10HolderPct: number;
  mintAuthorityRevoked: boolean;
  freezeAuthorityRevoked: boolean;
}

/** Acik pozisyon. */
export interface Position {
  mint: string;
  source: TokenCandidate["source"];
  entrySol: number;        // alima harcanan SOL
  tokenAmount: number;     // alinan token miktari (raw degil, ui amount)
  entryPriceSol: number;   // token basina SOL
  openedAt: number;        // epoch ms
}

/** Bir filtrenin neden gectigini/kaldigini aciklayan sonuc. */
export interface FilterResult {
  ok: boolean;
  reason: string;
}
