import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "../core/config.js";
import { checkTradability } from "../trade/jupiter.js";
import type { TokenCandidate, VettedCandidate, FilterResult } from "../core/types.js";

/**
 * Rug/honeypot riskini azaltmak icin on-chain kontroller.
 * Hicbiri %100 garanti degil; sadece en bariz tuzaklari eler.
 */
export async function vetCandidate(
  conn: Connection,
  c: TokenCandidate
): Promise<{ result: FilterResult; vetted?: VettedCandidate }> {
  const mint = new PublicKey(c.mint);

  // 1) Mint hesabini cek: mint & freeze authority durumu + arz
  const mintInfo = await getMintAuthorities(conn, mint);
  if (config.requireMintAuthRevoked && !mintInfo.mintAuthorityRevoked) {
    return { result: fail("mint authority iptal edilmemis (sonsuz basim riski)") };
  }
  if (config.requireFreezeAuthRevoked && !mintInfo.freezeAuthorityRevoked) {
    return { result: fail("freeze authority aktif (token dondurme/honeypot riski)") };
  }

  // 2) Holder dagilimi: en buyuk hesaplar.
  //    getTokenLargestAccounts bazi shared RPC'lerde (Chainstack Developer) kapali;
  //    o durumda bu filtreyi atlar ama uyari veririz (guvenlik zayiflar).
  const dist = await getHolderDistribution(conn, mint);
  if (dist) {
    if (dist.holders < config.minHolders) {
      return { result: fail(`holder sayisi dusuk: ${dist.holders} < ${config.minHolders}`) };
    }
    if (dist.top10Pct > config.maxTop10HolderPct) {
      return {
        result: fail(`ilk 10 cuzdan cok yogun: %${dist.top10Pct.toFixed(0)} > %${config.maxTop10HolderPct}`),
      };
    }
  } else if (config.holderFilterStrict) {
    return { result: fail("holder dagilimi okunamadi (RPC) ve HOLDER_FILTER_STRICT=true") };
  } else {
    console.warn(`[filtre ${c.mint.slice(0, 4)}..] UYARI: holder dagilimi okunamadi (RPC hatasi/asiri yuk) -> filtre atlandi`);
  }

  // 3) Tradability (honeypot + likidite proxy'si): Jupiter al/sat round-trip teklifi.
  //    Satis route'u yoksa veya geri donen SOL cok dusukse token sagliksizdir.
  //    Bu, havuz-reserve likidite hesabinin yerine gecen, gercekten calisan kontrol.
  const trad = await checkTradability(c.mint, config.maxSolPerTrade);
  if (!trad.tradable) {
    return { result: fail(trad.reason) };
  }
  if (trad.roundTripRetainedPct < config.minRoundTripRetainedPct) {
    return {
      result: fail(
        `round-trip kayipli: %${trad.roundTripRetainedPct.toFixed(0)} geri donuyor ` +
          `(< %${config.minRoundTripRetainedPct}) -> honeypot/agir vergi/illikit`
      ),
    };
  }
  // Alis veya satis price-impact'i tavani asarsa atla (ince likidite).
  // NOT: Jupiter pump rotalarinda impact'i %100 (=1.0) placeholder'i olarak doner;
  // bu GUVENILMEZ. O durumda impact'e bakmayiz, round-trip (yukarida) zaten karar verdi.
  const worstImpact = Math.max(trad.buyImpactPct, trad.sellImpactPct);
  const impactReliable = worstImpact < 99.9;
  if (impactReliable && worstImpact > config.maxPriceImpactPct) {
    return {
      result: fail(
        `price impact yuksek: %${worstImpact.toFixed(1)} > %${config.maxPriceImpactPct} -> ince likidite`
      ),
    };
  }

  // 4) RUG FILTRESI — likidite tabani + bekle-ve-dogrula.
  //    Rug'larin buyuk cogunlugu havuz acildiktan SANIYELER sonra likiditeyi
  //    ceker. Erken girme yarisini zaten kazanamiyoruz (ucretsiz altyapi);
  //    onun yerine LIQUIDITY_RECHECK_DELAY_S bekleyip likidite hala yerinde mi
  //    diye bakariz. Dusen/cekilen havuz = ELENIR. Hayatta kalan havuza gireriz.
  const liquiditySol = c.liquiditySol ?? 0;
  if (c.liquiditySol === undefined || !c.poolWsolVault) {
    return { result: fail("havuz likiditesi okunamadi -> rug riski olculemez, atla") };
  }
  if (liquiditySol < config.minLiquiditySol) {
    return { result: fail(`likidite dusuk: ${liquiditySol.toFixed(1)} < ${config.minLiquiditySol} SOL`) };
  }
  if (config.liquidityRecheckDelayS > 0) {
    await new Promise((r) => setTimeout(r, config.liquidityRecheckDelayS * 1000));
    const nowSol = await getVaultSol(conn, c.poolWsolVault);
    if (nowSol === null) {
      return { result: fail("likidite yeniden-kontrolu basarisiz (kasa okunamadi) -> atla") };
    }
    const dropPct = ((liquiditySol - nowSol) / liquiditySol) * 100;
    if (nowSol < config.minLiquiditySol || dropPct > config.maxLiquidityDropPct) {
      return {
        result: fail(
          `RUG sinyali: likidite ${liquiditySol.toFixed(1)} -> ${nowSol.toFixed(1)} SOL ` +
            `(%${dropPct.toFixed(0)} dusus, esik %${config.maxLiquidityDropPct})`
        ),
      };
    }
    // Bekleme sonrasi token hala satilabilir mi? (rug'in baska turu: satis kapatma)
    const trad2 = await checkTradability(c.mint, config.maxSolPerTrade);
    if (!trad2.tradable || trad2.roundTripRetainedPct < config.minRoundTripRetainedPct) {
      return { result: fail(`bekleme sonrasi satilabilirlik kayboldu: ${trad2.reason}`) };
    }
  }

  // 5) SCAM/SOSYAL IZ — DexScreener (ucretsiz, anahtarsiz).
  //    "Sakin" filtre: sosyal iz YOKSA elemez (taze token'da normal), sadece
  //    bariz scam desenlerini eler: herkes aliyor + KIMSE satamiyor = honeypot.
  const dex = await dexScreenerCheck(c.mint);
  if (!dex.ok) {
    return { result: fail(dex.reason) };
  }
  if (dex.note) console.log(`[filtre ${c.mint.slice(0, 4)}..] ${dex.note}`);

  // 6) RugCheck topluluk risk skoru (ucretsiz API). Telegram/mobil scam
  //    operasyonlari genelde burada hizla isaretlenir. Erisilemezse NOTR.
  const rug = await rugCheckScore(c.mint);
  if (!rug.ok) {
    return { result: fail(rug.reason) };
  }
  if (rug.note) console.log(`[filtre ${c.mint.slice(0, 4)}..] ${rug.note}`);

  const vetted: VettedCandidate = {
    ...c,
    liquiditySol,
    holders: dist?.holders ?? -1,
    top10HolderPct: dist?.top10Pct ?? -1,
    mintAuthorityRevoked: mintInfo.mintAuthorityRevoked,
    freezeAuthorityRevoked: mintInfo.freezeAuthorityRevoked,
  };
  return { result: { ok: true, reason: "tum filtreler gecti" }, vetted };
}

async function getMintAuthorities(
  conn: Connection,
  mint: PublicKey
): Promise<{ mintAuthorityRevoked: boolean; freezeAuthorityRevoked: boolean }> {
  const info = await conn.getParsedAccountInfo(mint);
  const data = info.value?.data;
  if (!data || !("parsed" in data)) {
    // Parse edilemezse guvenli tarafta kal: iptal edilmemis say.
    return { mintAuthorityRevoked: false, freezeAuthorityRevoked: false };
  }
  const parsed = data.parsed?.info ?? {};
  return {
    mintAuthorityRevoked: parsed.mintAuthority === null,
    freezeAuthorityRevoked: parsed.freezeAuthority === null,
  };
}

async function getHolderDistribution(
  conn: Connection,
  mint: PublicKey
): Promise<{ holders: number; top10Pct: number } | null> {
  // getTokenLargestAccounts ilk 20 hesabi verir; tam holder sayisi icin
  // getProgramAccounts ile token account taramasi gerekir (maliyetli).
  // Helius free "account index service overloaded" hatasini SIK doner;
  // gecici oldugu icin kisa backoff'la 3 kez deneriz, sonra null (filtre atlanir).
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const largest = await conn.getTokenLargestAccounts(mint);
      const supply = await conn.getTokenSupply(mint);
      const total = Number(supply.value.amount);
      const accounts = largest.value;
      const top10 = accounts.slice(0, 10).reduce((s, a) => s + Number(a.amount), 0);
      const top10Pct = total > 0 ? (top10 / total) * 100 : 100;
      // Yaklasik holder sayisi: nonzero largest hesap sayisi (alt sinir).
      const holders = accounts.filter((a) => Number(a.amount) > 0).length;
      return { holders, top10Pct };
    } catch {
      if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  return null;
}

/**
 * DexScreener'dan web/sosyal iz + islem deseni kontrolu.
 * API ucretsiz/anahtarsiz; cok taze token henuz indekslenmemis olabilir ->
 * o durumda NOTR gecilir (sinyal hacmini bogmamak icin eleme yok).
 */
async function dexScreenerCheck(
  mint: string
): Promise<{ ok: boolean; reason: string; note?: string }> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!res.ok) return { ok: true, reason: "dexscreener erisilemedi -> notr" };
    const data = (await res.json()) as {
      pairs?: {
        liquidity?: { usd?: number };
        txns?: { m5?: { buys?: number; sells?: number } };
        info?: { websites?: unknown[]; socials?: unknown[] };
      }[];
    };
    const pair = data.pairs?.[0];
    if (!pair) return { ok: true, reason: "henuz indekslenmemis -> notr" };

    const buys = pair.txns?.m5?.buys ?? 0;
    const sells = pair.txns?.m5?.sells ?? 0;
    if (buys >= 10 && sells === 0) {
      return { ok: false, reason: `HONEYPOT deseni: 5 dk'da ${buys} alis, 0 satis` };
    }
    const liqUsd = pair.liquidity?.usd ?? 0;
    if (liqUsd > 0 && liqUsd < 2000) {
      return { ok: false, reason: `dexscreener likidite cok dusuk: $${liqUsd.toFixed(0)}` };
    }
    const hasSocial =
      (pair.info?.websites?.length ?? 0) > 0 || (pair.info?.socials?.length ?? 0) > 0;
    return {
      ok: true,
      reason: "dexscreener temiz",
      note: hasSocial
        ? `sosyal iz VAR (site/sosyal medya baglantili) ✓`
        : `sosyal iz yok (taze token, notr)`,
    };
  } catch {
    return { ok: true, reason: "dexscreener hatasi -> notr" };
  }
}

/**
 * RugCheck risk ozeti (ucretsiz, anahtarsiz). "danger" seviyesi varsa eler;
 * API kapali/indekslenmemis ise NOTR gecer (sinyal hacmini bogma).
 */
async function rugCheckScore(
  mint: string
): Promise<{ ok: boolean; reason: string; note?: string }> {
  try {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: true, reason: `rugcheck ${res.status} -> notr` };
    const r = (await res.json()) as {
      score?: number;
      risks?: { name?: string; level?: string }[];
    };
    const dangers = (r.risks ?? []).filter((x) => x.level === "danger");
    if (dangers.length > 0) {
      return {
        ok: false,
        reason: `RugCheck TEHLIKE: ${dangers.map((d) => d.name).join(", ")}`,
      };
    }
    return { ok: true, reason: "rugcheck temiz", note: `rugcheck skor=${r.score ?? "?"} ✓` };
  } catch {
    return { ok: true, reason: "rugcheck erisilemedi -> notr" };
  }
}

/** Havuz WSOL kasasinin guncel SOL miktari; okunamazsa null. */
async function getVaultSol(conn: Connection, vault: string): Promise<number | null> {
  try {
    const bal = await conn.getTokenAccountBalance(new PublicKey(vault));
    return bal.value.uiAmount ?? 0;
  } catch {
    return null;
  }
}

function fail(reason: string): FilterResult {
  return { ok: false, reason };
}
