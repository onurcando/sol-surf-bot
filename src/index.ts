import { config, printConfigBanner } from "./core/config.js";
import { loadWallet, makeConnection, getSolBalance } from "./core/wallet.js";
import { RiskManager } from "./core/risk.js";
import { SourceManager } from "./sources/index.js";
import { vetCandidate } from "./filters/safety.js";
import { buyToken, sellToken, quoteSellValue } from "./trade/jupiter.js";
import type { TokenCandidate, Position } from "./core/types.js";

async function main(): Promise<void> {
  printConfigBanner();

  const conn = makeConnection();
  const wallet = loadWallet();
  const risk = new RiskManager();

  const bal = await getSolBalance(conn, wallet.publicKey);
  console.log(`Baslangic bakiye: ${bal.toFixed(4)} SOL`);
  if (!config.dryRun && bal < config.maxSolPerTrade) {
    throw new Error("Bakiye tek islem limitinden dusuk; islem yapilamaz.");
  }

  const sources = new SourceManager(conn);

  // Hiz siniri: shared RPC 25 req/s; her aday birkac cagri yapar.
  // Ayni anda en fazla MAX_INFLIGHT aday isle, fazlasini DUSUR (firehose'da
  // zaten hepsini analiz edemeyiz; bos yere 429 yemeyelim).
  const MAX_INFLIGHT = 2;
  let inFlight = 0;
  let dropped = 0;

  sources.on("candidate", (c: TokenCandidate) => {
    if (inFlight >= MAX_INFLIGHT) {
      dropped++;
      if (dropped % 50 === 0) console.log(`(hiz siniri: ${dropped} aday dusuruldu)`);
      return;
    }
    inFlight++;
    handleCandidate(conn, wallet, risk, c)
      .catch((err) => console.error(`[aday ${short(c.mint)}] hata:`, (err as Error).message))
      .finally(() => {
        inFlight--;
      });
  });

  await sources.start();

  // Acik pozisyonlari periyodik kontrol et (TP/SL/zaman cikisi)
  const monitor = setInterval(() => {
    void monitorPositions(conn, wallet, risk);
  }, config.monitorIntervalMs);

  // Temiz kapanis
  const shutdown = async () => {
    clearInterval(monitor);
    await sources.stop();
    console.log("Kapatildi.", risk.summary());
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function handleCandidate(
  conn: ReturnType<typeof makeConnection>,
  wallet: ReturnType<typeof loadWallet>,
  risk: RiskManager,
  c: TokenCandidate
): Promise<void> {
  const gate = risk.canOpen(c.mint);
  if (!gate.ok) {
    console.log(`[aday ${short(c.mint)}] atlandi: ${gate.reason}`);
    return;
  }

  const { result, vetted } = await vetCandidate(conn, c);
  if (!result.ok || !vetted) {
    console.log(`[aday ${short(c.mint)}] filtre eledi: ${result.reason}`);
    return;
  }

  console.log(
    `[ALIM ${short(c.mint)}] kaynak=${c.source} likidite=${vetted.liquiditySol}SOL ` +
      `holder=${vetted.holders} top10=%${vetted.top10HolderPct.toFixed(0)}`
  );

  const outcome = await buyToken(conn, wallet, c.mint, config.maxSolPerTrade);
  const tag = outcome.dryRun ? "DRY" : outcome.signature?.slice(0, 8);
  console.log(
    `[ALINDI ${short(c.mint)}] ${config.maxSolPerTrade}SOL -> ${outcome.outAmount} token ` +
      `(impact %${outcome.priceImpactPct.toFixed(2)}) ${tag}`
  );

  const pos: Position = {
    mint: c.mint,
    source: c.source,
    entrySol: config.maxSolPerTrade,
    tokenAmount: outcome.outAmount,
    entryPriceSol: config.maxSolPerTrade / Math.max(outcome.outAmount, 1e-9),
    openedAt: Date.now(),
  };
  risk.open(pos);
}

async function monitorPositions(
  conn: ReturnType<typeof makeConnection>,
  wallet: ReturnType<typeof loadWallet>,
  risk: RiskManager
): Promise<void> {
  for (const pos of risk.openPositions()) {
    try {
      // Degerleme SADECE teklifle yapilir — gercek satis yalniz cikis aninda.
      // (Onceki surum her turda sellToken cagiriyordu; canli modda bu, alimdan
      // saniyeler sonra kosulsuz satis demekti. 2026-06-10'un ana zarar nedeni.)
      const exitSol = await quoteSellValue(pos.mint, pos.tokenAmount);
      if (exitSol === null) {
        // Rota kayboldu = likidite cekildi (rug). Token satilamaz; -%100 yaz.
        risk.close(pos.mint, 0);
        console.log(
          `[SATIS ${short(pos.mint)}] sebep=RUG (rota kayboldu) pnl=%-100 | ${risk.summary()}`
        );
        continue;
      }
      const pnlPct = ((exitSol - pos.entrySol) / pos.entrySol) * 100;
      const heldSec = (Date.now() - pos.openedAt) / 1000;

      const hitTP = pnlPct >= config.takeProfitPct;
      const hitSL = pnlPct <= -config.stopLossPct;
      const hitTime = heldSec >= config.maxHoldSeconds;

      if (hitTP || hitSL || hitTime) {
        const why = hitTP ? "TP" : hitSL ? "SL" : "ZAMAN";
        const out = await sellToken(conn, wallet, pos.mint, pos.tokenAmount);
        risk.close(pos.mint, out.outAmount);
        console.log(
          `[SATIS ${short(pos.mint)}] sebep=${why} pnl=%${pnlPct.toFixed(1)} ` +
            `tut=${heldSec.toFixed(0)}s -> ${out.outAmount.toFixed(4)}SOL | ${risk.summary()}`
        );
      }
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("token bakiyesi yok")) {
        // Defter ile zincir uyusmuyor; pozisyonu kapat, sonsuz donguyu kes.
        risk.close(pos.mint, 0);
        console.log(`[poz ${short(pos.mint)}] zincirde bakiye yok -> defter pozisyonu kapatildi`);
        continue;
      }
      console.error(`[poz ${short(pos.mint)}] izleme hatasi:`, msg);
    }
  }
}

function short(mint: string): string {
  return `${mint.slice(0, 4)}..${mint.slice(-4)}`;
}

main().catch((err) => {
  console.error("Olumcul hata:", err);
  process.exit(1);
});
