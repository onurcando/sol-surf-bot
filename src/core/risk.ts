import { config } from "./config.js";
import type { Position } from "./types.js";

/**
 * Pozisyon limitlerini, gunluk zarar durdurucuyu ve acik pozisyonlari yonetir.
 * Bot tum alim/satim kararlarini buradan gecirir.
 */
export class RiskManager {
  private positions = new Map<string, Position>();
  private realizedPnlSol = 0;     // gun ici gerceklesmis kar/zarar
  private dayStart = todayKey();
  private halted = false;

  /** Yeni alim yapilabilir mi? */
  canOpen(mint: string): { ok: boolean; reason: string } {
    this.rolloverDayIfNeeded();
    if (this.halted) return { ok: false, reason: "gunluk zarar limiti -> bot durdu" };
    if (this.positions.has(mint)) return { ok: false, reason: "bu token'da zaten acik pozisyon var" };
    if (this.positions.size >= config.maxOpenPositions) {
      return { ok: false, reason: `acik pozisyon limiti dolu (${config.maxOpenPositions})` };
    }
    return { ok: true, reason: "ok" };
  }

  open(pos: Position): void {
    this.positions.set(pos.mint, pos);
  }

  get(mint: string): Position | undefined {
    return this.positions.get(mint);
  }

  openPositions(): Position[] {
    return [...this.positions.values()];
  }

  /** Pozisyon kapaninca cagir: net SOL kar/zarari kaydet. */
  close(mint: string, exitSol: number): void {
    const pos = this.positions.get(mint);
    if (!pos) return;
    const pnl = exitSol - pos.entrySol;
    this.realizedPnlSol += pnl;
    this.positions.delete(mint);
    if (this.realizedPnlSol <= -config.dailyLossLimitSol) {
      this.halted = true;
      console.warn(
        `⛔ Gunluk zarar limiti asildi (${this.realizedPnlSol.toFixed(4)} SOL). Yeni alim durduruldu.`
      );
    }
  }

  isHalted(): boolean {
    this.rolloverDayIfNeeded();
    return this.halted;
  }

  summary(): string {
    return `acik=${this.positions.size} gerceklesmis_pnl=${this.realizedPnlSol.toFixed(4)}SOL`;
  }

  private rolloverDayIfNeeded(): void {
    const k = todayKey();
    if (k !== this.dayStart) {
      this.dayStart = k;
      this.realizedPnlSol = 0;
      this.halted = false;
    }
  }
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}
