// cbBTC 1-minute scalp bot for make.fun's "BTC scalp race on 1-minute bars".
//
// Idea, from backtesting the published 24h dev window (1,440 bars):
//   * The window drifts up (+290 bps) but is choppy hour to hour, so a bot that
//     is flat misses the drift and a bot that whipsaws on every 1-minute EMA
//     cross bleeds fees. The graded baselines show the same: buy-and-hold
//     +25.32 USDC, ema-cross -74.32, rsi-bollinger -13.57 on dev.
//   * What survives costs is a mostly-long bot that trims exposure when the
//     market is stretched high and buys the dip back when it is stretched low,
//     in slices of about 10% of equity (the $100 minimum notional is ~10% of
//     the $1,000 start, so smaller steps cannot fire anyway).
//   * The trim/buy signal is a composite of three mean-reversion readings,
//     each clipped to [-1, 1]: the close's distance from its 15-bar SMA
//     (z15, in bps, scaled by 40), RSI(14) centred on 50 (scaled by 25),
//     and the 10-bar return (in bps, scaled by 40). The composite score
//     maps linearly onto a target exposure between 50% and 100% of equity.
//   * The bot rebalances only when the target is at least 10 points of
//     equity away from the current exposure, so it does not churn on noise.
//   * Backtested on the dev window (same fill model as the rules: 4 bps fee,
//     2 bps slippage, constant-product impact against the fill bar's open
//     depth, fills at the next bar's open): net PnL +3.45 USDC, 166 trades,
//     max drawdown 2.86% -- profitable, and every 4-hour block of the window
//     makes at least 21 trades, so it clears the race window's 20-trade bar
//     in every block of the dev data.
//
// The bot is fully deterministic: every decision is a pure function of the
// bars it has been sent. No clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Minimum notional of a buy, and minimum value of a sell, in quote units
// (USDC, 6 decimals): $100 = 100_000_000.
const MIN_NOTIONAL = 100_000_000n;
// Rebalance only when the target exposure differs from the current one by
// at least this share of equity.
const STEP = 0.10;
// Lowest exposure the controller will trim to (50% of equity).
const LO_FRACTION = 0.50;
// Worst slippage the harness may fill at, measured from the latest close.
const MAX_SLIPPAGE_BPS = 300;

const clip = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));

class ScalpBot {
  // Closed prices as plain numbers (raw price units; only ratios are used,
  // so the price scale cancels). RSI state, Wilder-smoothed.
  private closes: number[] = [];
  private avgGain: number | null = null;
  private avgLoss: number | null = null;
  private started = false;

  private sma(period: number): number | null {
    if (this.closes.length < period) return null;
    let sum = 0;
    for (let i = this.closes.length - period; i < this.closes.length; i++) sum += this.closes[i]!;
    return sum / period;
  }

  private rsi(): number | null {
    if (this.avgGain === null || this.avgLoss === null) return null;
    if (this.avgLoss === 0) return 100;
    return 100 - 100 / (1 + this.avgGain / this.avgLoss);
  }

  private recordClose(raw: bigint): void {
    const c = Number(raw);
    const n = this.closes.length;
    if (n > 0) {
      const prev = this.closes[n - 1]!;
      const gain = Math.max(c - prev, 0);
      const loss = Math.max(prev - c, 0);
      if (this.avgGain === null || this.avgLoss === null) {
        this.avgGain = gain;
        this.avgLoss = loss;
      } else {
        this.avgGain = (this.avgGain * 13 + gain) / 14;
        this.avgLoss = (this.avgLoss * 13 + loss) / 14;
      }
    }
    this.closes.push(c);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Only the bar this batch actually carries is fresh: on a gap minute the
    // harness sends no bar for the symbol and state.latest would be stale,
    // so a duplicate close must not enter the indicators.
    const fresh = batch.bars.find((b) => b.symbol === SYMBOL);
    if (fresh === undefined) return [];
    this.recordClose(BigInt(fresh.c));

    // Warm-up batches cannot trade; keep building history through them.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const pos = state.positions.get(SYMBOL);
    const posQty = pos?.qty ?? 0n;
    const equity = state.equity;
    if (equity <= 0n) return [];

    // First tradeable bar: go all in. The drift of the window is the bot's
    // main source of return; the controller below only trims from here.
    if (!this.started) {
      this.started = true;
      if (posQty === 0n && state.cash >= MIN_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Need a full 15-bar SMA, a seeded RSI and a 10-bar return.
    const sma15 = this.sma(15);
    const rsi14 = this.rsi();
    if (sma15 === null || rsi14 === null || this.closes.length < 11) return [];
    const c = this.closes[this.closes.length - 1]!;
    const c10 = this.closes[this.closes.length - 11]!;

    // Composite mean-reversion score in [-1, 1]: +1 stretched high, -1 stretched low.
    const z15 = clip(((c / sma15 - 1) * 10000) / 40, -1, 1);
    const rsiN = clip((rsi14 - 50) / 25, -1, 1);
    const mom10 = clip(((c / c10 - 1) * 10000) / 40, -1, 1);
    const score = (z15 + rsiN + mom10) / 3;

    // Target exposure: 100% of equity when stretched low, 50% when stretched high.
    const target = 1 - (1 - LO_FRACTION) * ((score + 1) / 2);

    const posValue = state.value(SYMBOL, posQty, close);
    const current = Number(posValue) / Number(equity);

    if (target > current + STEP) {
      // Buy back toward the target, spending at most the cash on hand.
      const want = BigInt(Math.floor((target - current) * Number(equity)));
      const amount = want < state.cash ? want : state.cash;
      if (amount >= MIN_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    } else if (target < current - STEP) {
      // Trim the position toward the target.
      if (posQty > 0n && current > 0) {
        const qty = BigInt(Math.floor(Number(posQty) * ((current - target) / current)));
        if (qty > 0n && state.value(SYMBOL, qty, close) >= MIN_NOTIONAL) {
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  }
}

const bot = new ScalpBot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
