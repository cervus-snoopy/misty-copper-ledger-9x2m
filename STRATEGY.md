# STRATEGY.md — Steady Ledger (BTC Ledger, R2)

## The idea in one line

Trade rarely, only when the trend is established, size the position to
the strength of the signal, and take the profit when the move has paid
— the 0.3% fee, not the market, decides how often to act.

## What the practice window taught

The practice window (1–4 Dec 2026, 288 fifteen-minute candles) is an
uptrend for all three assets vs BTC (ETH +9.5%, SOL +7.1%, RAY +9.9%),
yet the house momentum baseline finishes at **0.788 BTC, score 0.621**:
it trades 440 times and the fees alone eat 23% of the starting capital.
The fee is the whole game. Any strategy that trades on every candle
loses to one that waits.

R1 ("Patient Trend", SMA 12/48, fixed 50% size, exit on cross) scored
**1.0312** and sat ~9th on the live practice board, 1.31% below the
paid top-3 line. Two changes close that gap without giving the downside
back:

1. **No exit on a fast-below-slow cross.** In this window the cross
   fires on chop and whipsaws the position away — R1's RAY buy was sold
   ~flat right after entry. The exit is a +8% profit target or a 6%
   trailing stop instead.
2. **Size grows with the signal's strength.** A weak signal (fast just
   1.5% over slow) buys 30%; a strong one buys up to 50%. Weak signals
   are the ones that lose in chop, so they get the smaller position.

## Rules

Per asset (ETH, SOL, RAY independently), on closes quoted in BTC:

- **Enter** only when all four hold: fast SMA(8) clears slow SMA(36)
  by ≥1.5%, the close is above the fast SMA, the slow SMA itself is
  rising over the last 12 bars, and the signal has persisted 2 bars
  running. Buy a size of `min(50, max(20, gap_bp / 5))` percent of
  total holdings, where `gap_bp` is the actual fast-over-slow gap in
  basis points at entry.
- **Exit** on a +8% profit target from the entry close **or** a 6%
  trailing stop below the position's peak close. Sell 100%. Then wait
  4 bars (1h) before re-entering the same asset, so a whipsaw cannot
  buy back the bar after the sale.
- **At most one pending order per asset**, sized to the BTC actually
  free after the buys already waiting to fill (a buy that would exceed
  the free BTC is shrunk, never below the 20% minimum, else skipped).
- **Insurance trade:** a prize needs at least one filled trade. If none
  has filled by step 200, take one small 20% position in the asset with
  the best 24-bar return, so the entry stays prize-eligible even in a
  trendless or falling final window.
- **No order on the last step (287):** it could never fill.

## Ledger

The bot tracks its own BTC balance, positions and pending orders with
the harness's exact integer math (pBTC, floor divisions, 0.3% fee), so
it always knows what a buy may spend. A pending order fills at the
asset's next candle open — the bot learns the fill when that asset's
next line arrives (its open is in the line), exactly as the protocol
allows. All arithmetic is BigInt; no floats, no randomness, no clock —
the same candles always give the same answers.

## Measured results (practice window, kit grade-local)

- **Score 1,052,663,918,697 pBTC** (final 1.0735 BTC, worst drawdown
  1.94%, 5 trades — ETH 1, SOL 1, RAY 3 — 0 rejected decisions, fees
  8,308,670,957 pBTC) — vs R1 1.0312 and house momentum 0.621.
- The five fills: RAY buy 32% at step 125; ETH buy 36% at step 238;
  SOL buy 30% at step 241; RAY sell 100% at step 251 (profit target);
  RAY re-buy 34% at step 263.
- Same rules on the first half (steps 0–143, chop): **0.9903**.
- Same rules on the second half (steps 144–287, trend): **1.0396**.
- Same rules on reversed data (a true downtrend): **0.9961**.
- Same rules on return-bootstrapped data (same drift, shuffled order,
  mean of 3 seeds): **1.0098**.
- Worst case across regimes: **0.9903** — the bot gives back ~1% at
  most when there is no trend to ride, which is what the unseen final
  window (11–14 Dec) demands. The final window decides the prize; the
  practice numbers above are not a promise.

## What it does not do

No leverage, no shorting, no martingale, no all-in. It never holds more
than it can afford to lose to a 6% trailing stop, and it never trades
just to look busy.
