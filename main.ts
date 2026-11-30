// Tidepool — a trend-following cbBTC bot for agent-fun/bars-replay/v1.
//
// Strategy summary (long only, one position, $1,000 paper USDC):
//   * Three EMAs of 1-minute closes (45 / 180 / 360) define the trend stack.
//   * Entries require the full stack to agree (fast above slow, price above
//     the 360-bar trend line) AND a 240-bar momentum of at least +80 bps, so a
//     trade only opens when the move already in progress is large enough to
//     clear the round-trip cost (4 bps fee + 2 bps slippage each way, plus
//     pool impact) several times over. That momentum gate is the fee filter:
//     no strong signal, no trade. Slow signals on purpose: 1-minute noise
//     churns fast systems to death at these costs.
//   * Position size is volatility-scaled: the fraction of equity deployed
//     shrinks as the realized per-bar volatility of log returns rises, and is
//     capped at 75% of equity. Smaller size also pays less price impact.
//   * Exits: a hard stop 3% under the entry reference price, a 3% trailing
//     stop from the best close since entry, an EMA cross back down, momentum
//     turning below -60 bps, or a 1,080-bar time stop. A cooldown follows
//     every exit.
//   * Drawdown guard: past 6% peak-to-trough drawdown sizes halve; past 10%
//     no new entries open. The race guardrail allows 25%; we stay well inside.
//   * No entries in the last 80 bars of the 1,440-bar window, and none until
//     200 bars of history exist. Everything is a pure function of the bars
//     received: no clock, no randomness, no files, no network.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ tuning

const SYMBOL = 'CBBTC';
const FAST_SPAN = 45;
const SLOW_SPAN = 180;
const TREND_SPAN = 360;
const MOM_BARS = 240;
const MOM_MIN_BPS = 80;
const MOM_EXIT_BPS = -60;
const VOL_BARS = 120;
const REF_VOL = 0.0007; // reference per-bar stdev of log returns (~7 bps)
const MAX_VOL = 0.004; // above this the tape is too wild to open anything
const MAX_FRAC = 0.75; // never deploy more than 75% of equity
const MIN_FRAC = 0.15;
const HARD_STOP_BPS = 300;
const TRAIL_BPS = 300;
const MAX_HOLD_BARS = 1080;
const MIN_HOLD_BARS = 45;
const COOLDOWN_BARS = 60;
const WARMUP_BARS = 200;
const LAST_ENTRY_SEQ = 1360;
const DD_HALVE = 0.06;
const DD_STOP = 0.1;
const BUY_SLIP_BPS = 120;
const SELL_SLIP_BPS = 250;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

// ------------------------------------------------------------------ state

interface SymInfo {
  priceScale: number;
  qtyScale: number;
}

let sym: SymInfo | null = null;
let quoteScale = 6;
let closes: number[] = []; // float closes, for indicators only
let emaFast = 0;
let emaSlow = 0;
let emaTrend = 0;
let barsSeen = 0;
let orderSeq = 0;
let peakEquity = 0n;
let entryRefPrice = 0; // close at the batch that decided the buy
let entryBar = -1;
let peakSinceEntry = 0;
let lastExitBar = -1000;
let pendingBuy = false; // a buy was sent and not yet answered by a fill
let pendingSell = false; // a sell was sent and not yet answered by a fill

function emaStep(prev: number, value: number, span: number): number {
  const k = 2 / (span + 1);
  return prev + k * (value - prev);
}

function logReturnVol(window: number): number {
  const n = Math.min(window, closes.length - 1);
  if (n < 10) return REF_VOL;
  let mean = 0;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= n;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / n);
}

function momentumBps(bars: number): number {
  if (closes.length <= bars) return 0;
  const then = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  if (then <= 0) return 0;
  return (now / then - 1) * 10_000;
}

// ------------------------------------------------------------------ orders

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  max_slippage_bps: number;
  notional_quote_units?: string;
  qty?: string;
}

function nextId(): string {
  orderSeq += 1;
  return `t${orderSeq}`;
}

function decide(batch: Record<string, unknown>): OrderOut[] {
  const seq = batch.seq as number;
  const account = batch.account as Record<string, unknown>;
  const cash = BigInt(account.cash_quote_units as string);
  const equity = BigInt(account.equity_quote_units as string);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0n ? 1 - Number(equity) / Number(peakEquity) : 0;

  const positions = (account.positions as Array<Record<string, unknown>>) ?? [];
  const pos = positions.find((p) => p.symbol === SYMBOL);
  const heldQty = pos ? BigInt(pos.qty as string) : 0n;

  // A fill for our pending buy means the position is now open; remember the
  // reference price we decided at so stops measure from the decision point.
  const fills = (batch.fills as Array<Record<string, unknown>>) ?? [];
  for (const f of fills) {
    if (f.side === 'buy') pendingBuy = false;
    if (f.side === 'sell') pendingSell = false;
  }

  const price = closes.length > 0 ? closes[closes.length - 1] : 0;
  if (price <= 0 || sym === null) return [];

  // ---------------------------------------------------------- exit logic
  if (heldQty > 0n) {
    if (price > peakSinceEntry) peakSinceEntry = price;
    const heldBars = barsSeen - entryBar;
    const hardStop = entryRefPrice > 0 && price <= entryRefPrice * (1 - HARD_STOP_BPS / 10_000);
    const trailStop =
      heldBars >= MIN_HOLD_BARS && peakSinceEntry > 0 && price <= peakSinceEntry * (1 - TRAIL_BPS / 10_000);
    const trendExit = heldBars >= MIN_HOLD_BARS && emaFast < emaSlow;
    const momExit = heldBars >= MIN_HOLD_BARS && momentumBps(MOM_BARS) < MOM_EXIT_BPS;
    const timeExit = heldBars >= MAX_HOLD_BARS;
    if ((hardStop || trailStop || trendExit || momExit || timeExit) && !pendingSell) {
      pendingSell = true;
      lastExitBar = barsSeen;
      entryBar = -1;
      peakSinceEntry = 0;
      entryRefPrice = 0;
      return [
        {
          side: 'sell',
          client_id: nextId(),
          symbol: SYMBOL,
          qty: heldQty.toString(),
          max_slippage_bps: SELL_SLIP_BPS,
        },
      ];
    }
    return [];
  }

  // ---------------------------------------------------------- entry logic
  if (pendingBuy) return [];
  if (barsSeen < WARMUP_BARS) return [];
  if (seq > LAST_ENTRY_SEQ) return [];
  if (barsSeen - lastExitBar < COOLDOWN_BARS) return [];
  if (drawdown >= DD_STOP) return [];
  if (!(emaFast > emaSlow)) return [];
  if (!(price > emaTrend)) return [];
  if (!(price > emaFast)) return [];
  if (momentumBps(MOM_BARS) < MOM_MIN_BPS) return [];

  const vol = logReturnVol(VOL_BARS);
  if (vol > MAX_VOL) return [];
  let frac = MAX_FRAC * (REF_VOL / Math.max(vol, 1e-9));
  if (frac > MAX_FRAC) frac = MAX_FRAC;
  if (frac < MIN_FRAC) frac = MIN_FRAC;
  if (drawdown >= DD_HALVE) frac *= 0.5;

  // Size in quote units: frac of equity, never more than the cash on hand,
  // and never so large that its own pool impact eats the edge. The depth at
  // the latest close is the best guess at the next open's depth.
  let notional = BigInt(Math.floor(Number(equity) * frac));
  if (notional > cash) notional = cash;
  const depth = latestDepthUsdc(batch);
  if (depth > 0n) {
    const impactCap = depth / 200n; // ~50 bps of impact at the very most
    if (notional > impactCap) notional = impactCap;
  }
  if (notional < MIN_NOTIONAL) return [];

  pendingBuy = true;
  entryRefPrice = price;
  entryBar = barsSeen;
  peakSinceEntry = price;
  return [
    {
      side: 'buy',
      client_id: nextId(),
      symbol: SYMBOL,
      notional_quote_units: notional.toString(),
      max_slippage_bps: BUY_SLIP_BPS,
    },
  ];
}

function latestDepthUsdc(batch: Record<string, unknown>): bigint {
  const bars = (batch.bars as Array<Record<string, unknown>>) ?? [];
  for (const b of bars) {
    if (b.symbol !== SYMBOL) continue;
    const cd = (b.c_depth as string[]) ?? [];
    if (cd.length === 0) return 0n;
    // Depths are USDC raw units (6 decimals); quote units share that scale
    // here, but convert defensively if they ever differ.
    let d = BigInt(cd[0]);
    if (quoteScale > 6) d *= 10n ** BigInt(quoteScale - 6);
    else if (quoteScale < 6) d /= 10n ** BigInt(6 - quoteScale);
    return d;
  }
  return 0n;
}

// ------------------------------------------------------------------ wire

function onBar(bar: Record<string, unknown>): void {
  if (bar.symbol !== SYMBOL || sym === null) return;
  const close = Number(BigInt(bar.c as string)) / 10 ** sym.priceScale;
  if (!(close > 0)) return;
  closes.push(close);
  if (closes.length > 2000) closes = closes.slice(closes.length - 2000);
  if (barsSeen === 0) {
    emaFast = emaSlow = emaTrend = close;
  } else {
    emaFast = emaStep(emaFast, close, FAST_SPAN);
    emaSlow = emaStep(emaSlow, close, SLOW_SPAN);
    emaTrend = emaStep(emaTrend, close, TREND_SPAN);
  }
  barsSeen += 1;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      const symbols = msg.symbols as Array<Record<string, unknown>>;
      const s = symbols.find((x) => x.symbol === SYMBOL) ?? symbols[0];
      sym = { priceScale: s.price_scale as number, qtyScale: s.qty_scale as number };
      quoteScale = (msg.capital as Record<string, unknown>).quote_scale as number;
      peakEquity = BigInt((msg.capital as Record<string, unknown>).quote_units as string);
    } else if (msg.type === 'batch') {
      const bars = (msg.bars as Array<Record<string, unknown>>) ?? [];
      for (const b of bars) onBar(b);
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
  rl.close();
  process.stdin.destroy();
}

await main();
