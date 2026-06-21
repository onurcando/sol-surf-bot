import "dotenv/config";

/** Ortam degiskenini zorunlu olarak okur; yoksa hata firlatir. */
function reqStr(key: string): string {
  const v = process.env[key];
  if (!v || v.trim() === "") {
    throw new Error(`Eksik ortam degiskeni: ${key} (.env dosyana ekle)`);
  }
  return v.trim();
}

function num(key: string, def: number): number {
  const v = process.env[key];
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`${key} sayi olmali, gelen: "${v}"`);
  return n;
}

function bool(key: string, def: boolean): boolean {
  const v = process.env[key];
  if (v === undefined) return def;
  return v.trim().toLowerCase() === "true";
}

export const config = {
  rpc: {
    http: reqStr("RPC_HTTP_URL"),
    ws: reqStr("RPC_WS_URL"),
  },

  // Guvenlik kilitleri
  dryRun: bool("DRY_RUN", true),
  maxSolPerTrade: num("MAX_SOL_PER_TRADE", 0.02),
  maxOpenPositions: num("MAX_OPEN_POSITIONS", 3),
  dailyLossLimitSol: num("DAILY_LOSS_LIMIT_SOL", 0.1),

  // Strateji
  takeProfitPct: num("TAKE_PROFIT_PCT", 40),
  stopLossPct: num("STOP_LOSS_PCT", 20),
  maxHoldSeconds: num("MAX_HOLD_SECONDS", 180),
  slippageBps: num("SLIPPAGE_BPS", 300),

  // Sinyal kaynaklari
  enablePumpfunSource: bool("ENABLE_PUMPFUN_SOURCE", false), // bonding-curve; satislar ilk dakikada 0x1788 ile patliyor, ACMA
  enableRaydiumSource: bool("ENABLE_RAYDIUM_SOURCE", true),
  enablePumpswapSource: bool("ENABLE_PUMPSWAP_SOURCE", true), // pump.fun mezunlari (PumpSwap AMM havuzlari)

  // Izleme
  monitorIntervalMs: num("MONITOR_INTERVAL_MS", 1000), // pozisyon TP/SL kontrol sikligi
  debugJupiter: bool("DEBUG_JUPITER", false),          // ham Jupiter yanit alanlarini logla

  // Filtreler
  minLiquiditySol: num("MIN_LIQUIDITY_SOL", 10),
  // Rug filtresi: tespitten sonra bu kadar bekle, likidite hala yerindeyse gir.
  liquidityRecheckDelayS: num("LIQUIDITY_RECHECK_DELAY_S", 20),
  maxLiquidityDropPct: num("MAX_LIQUIDITY_DROP_PCT", 30),
  minRoundTripRetainedPct: num("MIN_ROUNDTRIP_RETAINED_PCT", 80), // al-sat sonrasi en az %X geri donmeli
  maxPriceImpactPct: num("MAX_PRICE_IMPACT_PCT", 10),             // alis/satis impact tavani (%)
  minHolders: num("MIN_HOLDERS", 15),
  maxTop10HolderPct: num("MAX_TOP10_HOLDER_PCT", 70),
  // true: holder dagilimi okunamayan aday ELENIR (az islem, cok guvenlik);
  // false: filtre atlanir, uyari verilir (mevcut davranis)
  holderFilterStrict: bool("HOLDER_FILTER_STRICT", false),
  requireMintAuthRevoked: bool("REQUIRE_MINT_AUTHORITY_REVOKED", true),
  requireFreezeAuthRevoked: bool("REQUIRE_FREEZE_AUTHORITY_REVOKED", true),
} as const;

export function printConfigBanner(): void {
  console.log("──────────────────────────────────────────────");
  console.log(" sol-surf-bot");
  console.log(`  MOD          : ${config.dryRun ? "DRY_RUN (simulasyon, zincire islem YOK)" : "CANLI (gercek SOL!)"}`);
  console.log(`  max/islem    : ${config.maxSolPerTrade} SOL`);
  console.log(`  acik poz lim : ${config.maxOpenPositions}`);
  console.log(`  gunluk zarar : ${config.dailyLossLimitSol} SOL'da dur`);
  console.log(`  TP / SL      : +%${config.takeProfitPct} / -%${config.stopLossPct}`);
  console.log(`  max tutma    : ${config.maxHoldSeconds}s`);
  console.log("──────────────────────────────────────────────");
}
