// Steady Ledger — a fee-disciplined SMA trend follower for btc-ledger/v1.
//
// The idea: trade rarely, only when the trend is established, and let the
// 0.3% fee — not the market — decide how often to act. Per asset (ETH,
// SOL, RAY vs BTC), on closes quoted in BTC:
//
//   - Enter only when fast SMA(8) clears slow SMA(36) by >= 1.5%, the
//     close is above the fast SMA, the slow SMA is rising over the last
//     12 bars, and the signal has persisted 2 bars running. Buy a size
//     that grows with the signal's strength (the actual fast-over-slow
//     gap in bp, divided by 5, clamped to 20-50% of total holdings):
//     weak signals get a small position, strong ones the full size.
//   - Exit on a +8% profit target from the entry close, or a 6%
//     trailing stop below the position's peak close. Sell 100%. No exit
//     on a fast-below-slow cross: in this window the cross fires on chop
//     and whipsaws the position away. Then wait 4 bars (1h) before
//     re-entering the same asset.
//   - At most one pending order per asset, sized to the BTC actually free
//     after the buys already waiting to fill (a buy that would exceed
//     the free BTC is shrunk, never below the 20% minimum, else skipped).
//   - Insurance trade: a prize needs at least one filled trade. If none
//     has filled by step 200, take one small 20% position in the asset
//     with the best 24-bar return, so the entry stays prize-eligible
//     even in a trendless or falling final window.
//   - No order is decided on the last step (287): it could never fill.
//
// The bot tracks its own BTC balance, positions and pending orders with
// the harness's exact integer math (pBTC, floor divisions, 0.3% fee), so
// it always knows what a buy may spend. All arithmetic is BigInt; no
// floats, no randomness, no clock — the same candles always give the
// same answers.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close, ms>,"open":"...","high":"...",
//     "low":"...","close":"...","volume":"0"} — prices are integer
//     decimal strings in pBTC per whole unit. One line per asset per
//     15-minute step, in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset:
//     {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Anything else counts as a hold.
//   - An order decided on an asset's line fills at the open of that
//     asset's next candle, the next step's (t + 15 minutes). When the
//     asset's next line is later (it had no candle at the next step) the
//     order was rejected and nothing changed. An order on the last step
//     never fills. Read lines until end of input, then exit.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone,
// never on a lone "\r"; every line read is answered, an empty one or one
// it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const N_STEPS = 288;
const LAST_STEP = N_STEPS - 1;

const FAST = 8;
const SLOW = 36;
const GAP_BP = 150;
const SLOPE_WIN = 12;
const CONFIRM = 2;
const BUY_CAP = 50;
const SIZE_DIV = 5;
const PROFIT_BP = 800;
const TRAIL_BP = 600;
const COOLDOWN = 4;
const INSURE_STEP = 200;

const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_BPS = 30n;
const BPS = 10_000n;
const MIN_PCT = 20;

const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof UNIVERSE)[number];

const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

/** One asset's view: its closes, its shadow position, and its order state. */
interface AssetView {
  closes: bigint[];
  slowSums: bigint[];
  latest: bigint;
  qty: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; stepT: number } | null;
  peak: bigint;
  entryClose: bigint;
  signalStreak: number;
  exitStreak: number;
  cooldownUntil: number;
}

const views = new Map<Asset, AssetView>();
for (const a of UNIVERSE) {
  views.set(a, {
    closes: [], slowSums: [], latest: 0n, qty: 0n, pending: null,
    peak: 0n, entryClose: 0n, signalStreak: 0, exitStreak: 0, cooldownUntil: 0,
  });
}

let btc = START_PBTC;
let tradesFilled = 0;
let insured = false;
let t0: number | null = null;

function smaSum(closes: bigint[], n: number): bigint | null {
  if (closes.length < n) return null;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s;
}

/** The 24-bar return in bp, or null when fewer than 25 closes exist. */
function ret24(v: AssetView): bigint | null {
  const cs = v.closes;
  if (cs.length < 25) return null;
  return ((cs[cs.length - 1]! - cs[cs.length - 25]!) * 10_000n) / cs[cs.length - 25]!;
}

/** Total holdings: the BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) if (v.qty > 0n) e += value(v.qty, v.latest);
  return e;
}

/** The BTC actually free for a new buy: the balance less the spend of the buys still waiting to fill. */
function freeBtc(): bigint {
  let waiting = 0n;
  for (const v of views.values()) if (v.pending?.side === 'buy') waiting += v.pending.amount;
  return btc - waiting;
}

/** The entry signal: fast clears slow by the gap, close above fast, slow rising. */
function entrySignal(v: AssetView, c: bigint, slowSum: bigint): boolean {
  const fastSum = smaSum(v.closes, FAST);
  if (fastSum === null) return false;
  // fast clears slow by at least GAP_BP (exact integer comparison).
  if (fastSum * BigInt(SLOW) * 10_000n < slowSum * BigInt(FAST) * BigInt(10_000 + GAP_BP)) return false;
  // close above the fast SMA.
  if (c * BigInt(FAST) <= fastSum) return false;
  // slow SMA rising over the last SLOPE_WIN bars (endpoint comparison).
  if (SLOPE_WIN > 0) {
    const hist = v.slowSums;
    if (hist.length <= SLOPE_WIN) return false;
    if (hist[hist.length - 1]! <= hist[hist.length - 1 - SLOPE_WIN]!) return false;
  }
  return true;
}

/**
 * The decision for one candle line. A line it cannot read (never sent by
 * the replay: not JSON, a price that is not a U64 decimal of at most 20
 * digits, an unknown asset) is answered hold, so it stays in lockstep
 * whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' || !(UNIVERSE as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;
  const a = asset as Asset;
  const v = views.get(a)!;
  const o = BigInt(open);
  const k = BigInt(close);
  if (t0 === null) t0 = (t as number);
  const step = Math.floor(((t as number) - t0) / STEP_MS);

  // The order decided on this asset's previous line filled at this line's
  // open only when this is the very next step. A later line means the
  // order was rejected (no candle) and nothing changed.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if ((t as number) === p.stepT + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / o;
        if (q !== 0n) {
          btc -= p.amount;
          v.qty += q;
          v.peak = k;
          v.entryClose = k;
          v.exitStreak = 0;
          tradesFilled += 1;
        }
      } else {
        const gross = value(p.amount, o);
        btc += afterFee(gross);
        v.qty -= p.amount;
        v.cooldownUntil = step + COOLDOWN;
        tradesFilled += 1;
      }
    }
  }

  v.latest = k;
  v.closes.push(k);
  const slowSum = smaSum(v.closes, SLOW);
  if (slowSum !== null) v.slowSums.push(slowSum);

  if (step >= LAST_STEP) return HOLD; // orders on the last step never fill.

  if (v.qty > 0n) {
    if (k > v.peak) v.peak = k;
    let exitNow = false;
    if (TRAIL_BP > 0 && k * 10_000n < v.peak * BigInt(10_000 - TRAIL_BP)) exitNow = true;
    if (exitNow) v.exitStreak += 1; else v.exitStreak = 0;
    if (PROFIT_BP > 0 && k * 10_000n >= v.entryClose * BigInt(10_000 + PROFIT_BP)) {
      exitNow = true;
      v.exitStreak = 99; // a profit target exits at once, no confirmation wait.
    }
    if (exitNow && v.exitStreak >= 1) {
      v.pending = { side: 'sell', amount: v.qty, stepT: t as number };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  if (v.pending !== null) return HOLD;

  // Insurance: a prize needs at least one filled trade. If none has
  // filled by step 200, take one small 20% position in the asset with
  // the best 24-bar return.
  if (!insured && step >= INSURE_STEP && tradesFilled === 0) {
    let anyPending = false;
    for (const w of views.values()) if (w.pending !== null) anyPending = true;
    if (!anyPending) {
      let best: Asset | null = null;
      let bestR: bigint | null = null;
      for (const [name, w] of views) {
        const r = ret24(w);
        if (r !== null && (bestR === null || r > bestR)) { best = name; bestR = r; }
      }
      if (best !== null && best === a) {
        insured = true;
        const spend = (equity() * 20n) / 100n;
        if (spend <= freeBtc()) {
          v.pending = { side: 'buy', amount: spend, stepT: t as number };
          return { action: 'buy', pct: 20 };
        }
        return HOLD;
      }
    }
  }

  if (slowSum === null) return HOLD;
  const raw = entrySignal(v, k, slowSum);
  v.signalStreak = raw ? v.signalStreak + 1 : 0;
  if (raw && v.signalStreak >= CONFIRM && step >= v.cooldownUntil) {
    let pct = BUY_CAP;
    // Size grows with the signal's strength: the actual fast-over-slow
    // gap in bp, divided by SIZE_DIV, clamped to the 20-50% range.
    const fastSum = smaSum(v.closes, FAST)!;
    const gapActual = ((fastSum * BigInt(SLOW) - slowSum * BigInt(FAST)) * 10_000n) / (slowSum * BigInt(FAST));
    pct = Math.min(pct, Math.max(MIN_PCT, Number(gapActual / BigInt(SIZE_DIV))));
    let spend = (equity() * BigInt(pct)) / 100n;
    const free = freeBtc();
    if (spend > free) {
      pct = Number((free * 100n) / equity());
      if (pct < MIN_PCT) return HOLD;
      spend = (equity() * BigInt(pct)) / 100n;
    }
    v.pending = { side: 'buy', amount: spend, stepT: t as number };
    return { action: 'buy', pct };
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
