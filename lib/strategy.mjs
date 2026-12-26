// Meridian Quality Momentum: signal, ranking and ticket math.
// Everything here is pure. Network reads, the clock and the broker live in bot.mjs.

export const UNIVERSE = Object.freeze([
  'AMDL', 'AMZU', 'AVL', 'BITU', 'BITX', 'BTCZ', 'BULZ', 'CRWG', 'DLLL', 'DPST', 'FAS',
  'FAZ', 'FNGU', 'GGLL', 'INTW', 'KORU', 'LABD', 'LABU', 'METU', 'MSFU', 'MSTU', 'MSTZ',
  'MULL', 'MUU', 'MUZ', 'MVLL', 'NAIL', 'NBIL', 'NBIZ', 'NEBX', 'NVD', 'NVDL', 'NVDQ',
  'NVDU', 'NVDX', 'ORCX', 'PTIR', 'RKLX', 'SBIT', 'SMCX', 'SMST', 'SNDG', 'SNDQ', 'SNDU',
  'SNXX', 'SOXL', 'SOXS', 'SPXL', 'SPXS', 'SPXU', 'SQQQ', 'TECL', 'TECS', 'TMF', 'TMV',
  'TQQQ', 'TSDD', 'TSLL', 'TSLQ', 'TSLZ', 'TSMX', 'UPRO', 'USD', 'UVXY', 'YANG', 'YINN',
]);

// Minute-of-day values are UTC. Dec 28-30 2026 are regular sessions: 14:30 to 21:00 UTC.
export const PARAMS = Object.freeze({
  minDollarVolume5d: 20_000_000,
  maxOpenGap: 0.08,
  momentumPicks: 2,
  reversalPicks: 1,
  momentumWeight: 0.29,
  reversalWeight: 0.38,
  totalExposureCap: 0.96,
  maxTicketFrac: 0.22,
  momentumSlice: 0.06,
  reversalSlice: 0.095,
  minTicket: 150,
  barMinutes: 5,
  openMinute: 570,
  cleanupMinute: 875,
  momentumDecisionMinute: 905,
  momentumWindowEndMinute: 915,
  reversalDecisionMinute: 1025,
  reversalWindowEndMinute: 1035,
  flattenMinute: 1200,
  flattenDeadlineMinute: 1255,
});

export const PHASES = Object.freeze(['cleanup', 'momentum', 'reversal', 'flatten']);

function dayDiff(laterDate, earlierDate) {
  const a = Date.parse(`${laterDate}T00:00:00Z`);
  const b = Date.parse(`${earlierDate}T00:00:00Z`);
  return Math.round((a - b) / 86400000);
}

/** Turn a Yahoo chart payload into bars carrying UTC date and minute-of-day. */
export function parseChart(payload) {
  const result = payload?.chart?.result?.[0];
  if (!result || !Array.isArray(result.timestamp)) return [];
  const quote = result.indicators?.quote?.[0] ?? {};
  const bars = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    const close = quote.close?.[i];
    if (close == null || !Number.isFinite(close) || close <= 0) continue;
    const ms = result.timestamp[i] * 1000;
    const iso = new Date(ms).toISOString();
    bars.push({
      ms,
      date: iso.slice(0, 10),
      minute: Math.floor(ms / 60000) % 1440,
      open: quote.open?.[i] ?? null,
      high: quote.high?.[i] ?? null,
      low: quote.low?.[i] ?? null,
      close,
      volume: quote.volume?.[i] ?? 0,
    });
  }
  return bars;
}

/** Collapse daily bars to one row per UTC date, oldest first; a later row for a date wins. */
export function splitDaily(bars) {
  const byDate = new Map();
  for (const bar of bars) byDate.set(bar.date, bar);
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Summary of the completed daily bars before `today`.
 * prev5 compares the last two weeks' endpoints (last close over the close five sessions back).
 * dv5 averages dollar volume over those five sessions.
 */
export function dailySnapshot(rows, today) {
  const prior = rows.filter((row) => row.date < today && row.close > 0);
  if (prior.length < 6) return null;
  const last = prior[prior.length - 1];
  // Ignore names whose last print is stale: they are halted, delisted or between listings.
  if (dayDiff(today, last.date) > 7) return null;
  const base = prior[prior.length - 6];
  const prev5 = last.close / base.close - 1;
  const dollar = [];
  for (const row of prior.slice(-5)) {
    const value = row.close * (row.volume > 0 ? row.volume : 0);
    if (value > 0) dollar.push(value);
  }
  const dv5 = dollar.length ? dollar.reduce((a, b) => a + b, 0) / dollar.length : 0;
  const todayRow = rows.find((row) => row.date === today);
  const todayOpen = todayRow && todayRow.open > 0 ? todayRow.open : null;
  return { prevClose: last.close, lastDate: last.date, prev5, dv5, todayOpen };
}

/** Opening price from the first regular-session five-minute bar, used when the daily row lags. */
export function openFromIntraday(bars, today) {
  const first = bars
    .filter((bar) => bar.date === today && bar.minute >= PARAMS.openMinute && bar.minute < PARAMS.openMinute + 30)
    .sort((a, b) => a.ms - b.ms)[0];
  if (!first) return null;
  const open = first.open ?? first.close;
  return open > 0 ? open : null;
}

/** Close of the latest five-minute bar that has finished by `cutoffMinute`, from today's bars only. */
export function completedClose(bars, cutoffMinute, today = null) {
  let best = null;
  for (const bar of bars) {
    if (today && bar.date !== today) continue;
    if (bar.minute < PARAMS.openMinute) continue;
    if (bar.minute + PARAMS.barMinutes > cutoffMinute) continue;
    if (!best || bar.ms > best.ms) best = bar;
  }
  return best;
}

/** Rank the five-day winners after liquidity and opening-gap filters. */
export function pickMomentum(rows, count = PARAMS.momentumPicks) {
  const pool = rows
    .filter((row) => {
      if (!row || !(row.todayOpen > 0) || !(row.prevClose > 0)) return false;
      if (!Number.isFinite(row.prev5) || !Number.isFinite(row.dv5)) return false;
      if (row.dv5 < PARAMS.minDollarVolume5d) return false;
      const gap = row.todayOpen / row.prevClose - 1;
      return gap <= PARAMS.maxOpenGap;
    })
    .map((row) => ({ ...row, gap: row.todayOpen / row.prevClose - 1 }))
    .sort((a, b) => b.prev5 - a.prev5 || (a.symbol < b.symbol ? -1 : 1));
  return { picks: pool.slice(0, count), pool, poolSize: pool.length };
}

/** Rank the weakest names against the prior close, biggest loser first. */
export function pickReversal(rows, count = PARAMS.reversalPicks) {
  const pool = rows
    .filter((row) => {
      if (!row || row.priceAt == null || !(row.priceAt > 0)) return false;
      if (!(row.prevClose > 0) || !(row.todayOpen > 0)) return false;
      return Number.isFinite(row.dv5) && row.dv5 >= PARAMS.minDollarVolume5d;
    })
    .map((row) => ({ ...row, rPrev: row.priceAt / row.prevClose - 1 }))
    .sort((a, b) => a.rPrev - b.rPrev || (a.symbol < b.symbol ? -1 : 1));
  return { picks: pool.slice(0, count), pool, poolSize: pool.length };
}

export function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

/** Dollars for one child order: what is left of the target, capped by slice, room and the 25% rule. */
export function ticketSize({ target, heldValue, sliceFrac, equity, investedValue, cap = PARAMS.totalExposureCap, maxTicketFrac = PARAMS.maxTicketFrac, minTicket = PARAMS.minTicket }) {
  const remaining = target - heldValue;
  if (!(remaining > 0) || !(equity > 0)) return 0;
  const room = cap * equity - investedValue;
  if (!(room > 0)) return 0;
  const dollars = Math.min(remaining, sliceFrac * equity, room, maxTicketFrac * equity);
  if (dollars < minTicket) return 0;
  return roundMoney(dollars);
}

/** Hardware guard for the final leg: never let planned long value pass the exposure cap. */
export function reversalTarget(equity, investedValue) {
  const room = Math.max(0, PARAMS.totalExposureCap * equity - investedValue);
  return roundMoney(Math.min(equity * PARAMS.reversalWeight, room));
}
