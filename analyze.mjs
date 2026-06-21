// bot.log'dan dry-run istatistigi cikarir: filtre dagilimi, giris/cikis,
// pnl dagilimi ve "hangi filtre kazandirirdi" segmentleri.
// Kullanim: node analyze.mjs [bot.log]
import fs from "node:fs";

const file = process.argv[2] ?? "bot.log";
const lines = fs.readFileSync(file, "utf8").split("\n");

// Sadece SON "veri toplama" calismasindan itibaren oku (son banner).
let start = 0;
lines.forEach((l, i) => { if (l.includes("Sinyal kaynaklari dinleniyor")) start = i; });
const L = lines.slice(start);

const elim = {};            // eleme sebebi -> sayi
const entries = {};         // mint -> { liq, holders, top10, source }
const exits = [];           // { mint, why, pnl, heldSec }

for (const l of L) {
  let m;
  if ((m = l.match(/filtre eledi: (.+)$/))) {
    const key = m[1].replace(/[0-9.$%]+/g, "#").slice(0, 60); // sayilari normalize et
    elim[key] = (elim[key] ?? 0) + 1;
  } else if ((m = l.match(/\[ALIM (\S+)\] kaynak=(\S+) likidite=([\d.]+)SOL holder=(-?\d+) top10=%(-?\d+)/))) {
    entries[m[1]] = { source: m[2], liq: Number(m[3]), holders: Number(m[4]), top10: Number(m[5]) };
  } else if ((m = l.match(/\[SATIS (\S+)\] sebep=(\S+) pnl=%(-?[\d.]+) (?:tut=(\d+)s )?/))) {
    exits.push({ mint: m[1], why: m[2], pnl: Number(m[3]), heldSec: Number(m[4] ?? 0) });
  } else if ((m = l.match(/\[SATIS (\S+)\] sebep=RUG/))) {
    exits.push({ mint: m[1], why: "RUG", pnl: -100, heldSec: 0 });
  }
}

const fmt = (n) => (n >= 0 ? "+" : "") + n.toFixed(1);
console.log(`=== SORFCU DRY-RUN RAPORU (son calisma, ${L.length} satir) ===\n`);

console.log("--- Filtre elemeleri ---");
Object.entries(elim).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${String(v).padStart(4)}x  ${k}`));

const closed = exits.filter((e) => entries[e.mint]);
console.log(`\n--- Islemler: ${Object.keys(entries).length} giris, ${exits.length} cikis ---`);
if (exits.length) {
  const pnls = exits.map((e) => e.pnl);
  const wins = pnls.filter((p) => p > 0).length;
  const avg = pnls.reduce((s, p) => s + p, 0) / pnls.length;
  const med = [...pnls].sort((a, b) => a - b)[Math.floor(pnls.length / 2)];
  console.log(`  kazanma orani : %${((wins / pnls.length) * 100).toFixed(0)} (${wins}/${pnls.length})`);
  console.log(`  ort pnl       : %${fmt(avg)}   medyan: %${fmt(med)}`);
  const byWhy = {};
  exits.forEach((e) => { (byWhy[e.why] ??= []).push(e.pnl); });
  for (const [w, ps] of Object.entries(byWhy)) {
    console.log(`  ${w.padEnd(6)}: ${ps.length} adet, ort %${fmt(ps.reduce((s, p) => s + p, 0) / ps.length)}`);
  }
}

// Segment analizi: hangi filtre esigi kazandirirdi?
function segment(name, pred) {
  const inSeg = closed.filter((e) => pred(entries[e.mint]));
  const out = closed.filter((e) => !pred(entries[e.mint]));
  const avg = (xs) => (xs.length ? xs.reduce((s, e) => s + e.pnl, 0) / xs.length : NaN);
  console.log(
    `  ${name.padEnd(28)} ICINDE: ${String(inSeg.length).padStart(3)} islem, ort %${fmt(avg(inSeg) || 0)}` +
      `   DISINDA: ${String(out.length).padStart(3)} islem, ort %${fmt(avg(out) || 0)}`
  );
}
if (closed.length) {
  console.log("\n--- Olasilik/segment analizi (filtre boyle olsaydi ne olurdu) ---");
  segment("likidite >= 30 SOL", (e) => e.liq >= 30);
  segment("likidite >= 80 SOL", (e) => e.liq >= 80);
  segment("holder verisi OKUNDU", (e) => e.holders >= 0);
  segment("holder >= 50", (e) => e.holders >= 50);
  segment("top10 <= %40", (e) => e.top10 >= 0 && e.top10 <= 40);
  segment("kaynak = raydium", (e) => e.source === "raydium");
}
console.log("\nNot: pnl'ler Jupiter teklif bazli simulasyondur; gercek fee/slippage haric.");
