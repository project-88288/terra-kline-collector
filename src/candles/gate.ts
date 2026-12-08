import type { Candle } from './aggregator';

/**
 * Holds one symbol's live 1m stream to a shared minute clock, so that every
 * symbol closes a minute (x=true) and opens the next one at the same moment,
 * and every rolled-up interval (3m .. 1w) rolls over together too.
 *
 * `released` is the open minute shared by all symbols (the derived symbol's,
 * which moves on only once both of its sources have closed the minute):
 *  - a candle of an earlier minute passes as is (a source catching up late);
 *  - a candle of the released minute passes with x=false, even if its source
 *    has already closed it;
 *  - a candle of a later minute is held, latest per minute.
 * When the clock advances, the held minutes before it are released in order
 * with their latest state (final), then the new open minute with x=false.
 * Until the clock is first set, everything passes.
 */
export class MinuteGate {
  private released: number | null = null;
  private readonly held = new Map<number, Candle>();

  constructor(private readonly emit: (c: Candle) => void) {}

  push(c: Candle): void {
    if (this.released === null || c.openTime < this.released) {
      this.emit(c);
      return;
    }
    this.held.set(c.openTime, c);
    if (c.openTime === this.released) this.emit({ ...c, isFinal: false });
  }

  advance(open: number): void {
    if (this.released !== null && open <= this.released) return;
    this.released = open;
    for (const t of [...this.held.keys()].sort((a, b) => a - b)) {
      if (t > open) break;
      const c = this.held.get(t)!;
      if (t < open) {
        this.held.delete(t);
        this.emit(c);
      } else {
        this.emit({ ...c, isFinal: false });
      }
    }
  }
}
