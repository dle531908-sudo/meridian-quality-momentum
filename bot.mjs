// Meridian Quality Momentum: live runner for predicted-stocks-week-01.
// Node 22+, standard library only. Market data comes from Yahoo Finance; orders go to
// predicted.gg tagged mf1.<commit8>.<n>. Every order id is written to a state file before
// it is sent, so a restart reconciles and replays without inventing a second identity.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  UNIVERSE, PARAMS, PHASES, parseChart, splitDaily, dailySnapshot, openFromIntraday, completedClose,
  pickMomentum, pickReversal, roundMoney, ticketSize, reversalTarget,
} from './lib/strategy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSIONS = Object.freeze(['2026-12-28', '2026-12-29', '2026-12-30']);
const YAHOO_HOSTS = Object.freeze(['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com']);
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const COMMIT8_PATTERN = /^[0-9a-f]{8}$/;
const DECIMAL_PATTERN = /^[0-9]+(\.[0-9]+)?$/;
const CANCEL_WAIT_MS = 3500;

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

export function utcParts(when) {
  const iso = when.toISOString();
  return {
    date: iso.slice(0, 10),
    minute: when.getUTCHours() * 60 + when.getUTCMinutes(),
    second: when.getUTCSeconds(),
    iso,
    ms: when.getTime(),
  };
}

function qtyString(value) {
  const raw = String(value ?? '').trim();
  if (DECIMAL_PATTERN.test(raw) && Number(raw) > 0) return raw;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num.toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
}

function readApiKey(env) {
  const inline = env.CT_API_KEY?.trim();
  if (inline) return inline;
  const file = env.PREDICTED_KEY_FILE?.trim();
  if (!file) throw new Error('set CT_API_KEY or PREDICTED_KEY_FILE');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const key = typeof parsed === 'string' ? parsed : parsed.api_key ?? parsed.apiKey;
  if (!key) throw new Error(`no api_key field in ${file}`);
  return String(key).trim();
}

export function loadConfig(env = process.env) {
  const baseUrl = (env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const commit8 = (env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_PATTERN.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 lowercase hex characters from the submitted commit');
  const stateDir = resolve(env.BOT_STATE_DIR?.trim() || join(HERE, 'state'));
  let nowOverride = null;
  if (env.BOT_NOW?.trim()) {
    nowOverride = new Date(env.BOT_NOW.trim());
    if (Number.isNaN(nowOverride.getTime())) throw new Error('BOT_NOW is not a valid ISO timestamp');
  }
  return {
    baseUrl,
    apiKey: readApiKey(env),
    commit8,
    stateDir,
    stateFile: env.BOT_STATE_FILE?.trim() || join(stateDir, 'meridian-state.json'),
    logFile: env.BOT_LOG_FILE?.trim() || join(stateDir, 'bot.log'),
    lockFile: env.BOT_LOCK_FILE?.trim() || join(stateDir, 'bot.lock'),
    dryRun: env.BOT_DRY_RUN === '1',
    once: env.ONCE === '1',
    tickMs: Math.max(1000, Number(env.BOT_TICK_MS ?? 4000)),
    cycleGapMs: Math.max(1000, Number(env.BOT_CYCLE_GAP_MS ?? 66000)),
    concurrency: Math.max(1, Math.min(8, Number(env.BOT_FETCH_CONCURRENCY ?? 5))),
    fetchTimeoutMs: Math.max(1000, Number(env.BOT_FETCH_TIMEOUT_MS ?? 9000)),
    apiTimeoutMs: Math.max(1000, Number(env.BOT_API_TIMEOUT_MS ?? 20000)),
    yahooHosts: YAHOO_HOSTS,
    sessions: SESSIONS,
    nowOverride: nowOverride ? nowOverride.getTime() : null,
  };
}

export function makeLogger(cfg) {
  mkdirSync(cfg.stateDir, { recursive: true });
  return function log(level, event, fields = {}) {
    const entry = { t: new Date().toISOString(), level, event, ...fields };
    const line = JSON.stringify(entry);
    console.log(line);
    try {
      appendFileSync(cfg.logFile, line + '\n');
    } catch {
      // Logging must never stop trading.
    }
  };
}

export class ApiError extends Error {
  constructor(status, code, message, body) {
    super(`HTTP ${status} ${code}: ${message}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class PredictedApi {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
  }

  async raw(method, path, { body, allow = [] } = {}) {
    const headers = { accept: 'application/json', authorization: `Bearer ${this.cfg.apiKey}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response = null;
    let text = '';
    let networkError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetch(this.cfg.baseUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.cfg.apiTimeoutMs),
        });
        text = await response.text();
        networkError = null;
        if (response.status === 429 || response.status >= 500) {
          await sleep(350 * (attempt + 1));
          continue;
        }
        break;
      } catch (err) {
        networkError = err;
        await sleep(450 * (attempt + 1));
      }
    }
    if (networkError) throw networkError;
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (response.ok || allow.includes(response.status)) return { status: response.status, json };
    const code = json?.code || `http_${response.status}`;
    const message = json?.message || text.slice(0, 200) || 'request failed';
    throw new ApiError(response.status, code, message, json);
  }

  async account() {
    return (await this.raw('GET', '/v1/account')).json;
  }

  async positions() {
    return (await this.raw('GET', '/v1/positions')).json;
  }

  async instrument(symbol) {
    const res = await this.raw('GET', `/v1/instruments/${encodeURIComponent(symbol)}`, { allow: [404] });
    return res.status === 404 ? null : res.json;
  }

  async findOrder(clientOrderId) {
    const res = await this.raw('GET', `/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}`, { allow: [404] });
    if (res.status === 404) return null;
    const items = res.json?.items ?? [];
    return items.find((item) => item.client_order_id === clientOrderId) ?? items[0] ?? null;
  }

  async openOrders() {
    const res = await this.raw('GET', '/v1/orders?status=open&limit=100');
    return res.json?.items ?? [];
  }

  async placeOrder(payload) {
    const res = await this.raw('POST', '/v1/orders', { body: payload, allow: [409, 422, 429] });
    if (res.status === 202 || res.status === 200 || res.status === 201) {
      return { ok: true, order: res.json?.order ?? null, receipt: res.json?.receipt ?? null };
    }
    return {
      ok: false,
      httpStatus: res.status,
      code: res.json?.code || `http_${res.status}`,
      message: res.json?.message || '',
      details: res.json?.details ?? null,
    };
  }

  async cancelOrder(orderId) {
    const res = await this.raw('DELETE', `/v1/orders/${encodeURIComponent(orderId)}`, { allow: [404, 409] });
    return { ok: res.status === 202, status: res.status };
  }
}

export class MarketData {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
  }

  async chart(symbol, query) {
    let failure = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const host = this.cfg.yahooHosts[attempt % this.cfg.yahooHosts.length];
      const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': BROWSER_UA, accept: 'application/json' },
          signal: AbortSignal.timeout(this.cfg.fetchTimeoutMs),
        });
        if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
        const payload = JSON.parse(await res.text());
        const bars = parseChart(payload);
        if (!bars.length) throw new Error(`Yahoo returned no bars for ${symbol}`);
        return bars;
      } catch (err) {
        failure = err;
        await sleep(220 * (attempt + 1));
      }
    }
    throw failure;
  }

  daily(symbol) {
    return this.chart(symbol, 'range=3mo&interval=1d&includePrePost=false');
  }

  intraday(symbol) {
    return this.chart(symbol, 'range=1d&interval=5m&includePrePost=false');
  }

  async mapPool(symbols, worker, limit = this.cfg.concurrency) {
    const results = new Array(symbols.length);
    let cursor = 0;
    const lanes = Array.from({ length: Math.min(limit, symbols.length) }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= symbols.length) return;
        const symbol = symbols[index];
        try {
          results[index] = { symbol, ok: true, value: await worker(symbol) };
        } catch (err) {
          results[index] = { symbol, ok: false, error: err?.message || String(err) };
        }
      }
    });
    await Promise.all(lanes);
    return results;
  }

  /** Daily summaries for the whole universe, keyed by symbol. */
  async dailyBoard(symbols, today) {
    const fetched = await this.mapPool(symbols, (symbol) => this.daily(symbol));
    const board = [];
    const missing = [];
    for (const item of fetched) {
      if (!item.ok) {
        missing.push(item.symbol);
        continue;
      }
      const rows = splitDaily(item.value);
      const snap = dailySnapshot(rows, today);
      if (!snap) {
        missing.push(item.symbol);
        continue;
      }
      board.push({ symbol: item.symbol, ...snap });
    }
    return { board, missing };
  }
}

export class StateStore {
  constructor(file, commit8, log) {
    this.file = file;
    this.log = log;
    this.data = this.read();
    if (this.data.commit8 && this.data.commit8 !== commit8) {
      throw new Error(`state file belongs to commit8 ${this.data.commit8}, refusing to trade under ${commit8}`);
    }
    this.data.commit8 = commit8;
  }

  read() {
    if (existsSync(this.file)) {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed && parsed.version === 1) return parsed;
    }
    return { version: 1, commit8: null, nextSeq: 1, days: {} };
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 1));
    renameSync(temp, this.file);
  }

  day(date) {
    if (!this.data.days[date]) this.data.days[date] = {};
    return this.data.days[date];
  }

  reserve(fields) {
    const seq = this.data.nextSeq;
    this.data.nextSeq = seq + 1;
    const record = {
      seq,
      cid: `mf1.${this.data.commit8}.${seq}`,
      status: 'pending',
      createdAt: new Date().toISOString(),
      ...fields,
    };
    this.save();
    return record;
  }
}

export function ensurePhase(day, name) {
  const phase = (day[name] ||= {});
  if (!Array.isArray(phase.orders)) phase.orders = [];
  return phase;
}

export async function readBook(ctx) {
  const [account, positionDoc] = await Promise.all([ctx.api.account(), ctx.api.positions()]);
  const items = positionDoc?.items ?? [];
  const stockPositions = items.filter((p) => p.asset_class === 'stock' && Number(p.qty) !== 0);
  const bySymbol = new Map();
  let longValue = 0;
  for (const position of stockPositions) {
    bySymbol.set(position.symbol, position);
    if (Number(position.qty) > 0) longValue += Math.max(0, Number(position.market_value ?? 0));
  }
  return { account, positions: items, stockPositions, bySymbol, longValue, equity: Number(account?.equity ?? 0) };
}

function heldValue(book, symbol) {
  const position = book.bySymbol.get(symbol);
  if (!position || !(Number(position.qty) > 0)) return 0;
  return Math.max(0, Number(position.market_value ?? 0));
}

export async function dispatchRecord(ctx, record) {
  const { api, store, log } = ctx;
  const payload = {
    client_order_id: record.cid,
    symbol: record.symbol,
    asset_class: 'stock',
    side: record.side,
    type: record.type || 'market',
    time_in_force: 'day',
  };
  if (record.notional !== undefined && record.notional !== null) payload.notional = String(record.notional);
  if (record.qty !== undefined && record.qty !== null) payload.qty = String(record.qty);
  record.lastAttemptAt = new Date().toISOString();
  let result;
  try {
    result = await api.placeOrder(payload);
  } catch (err) {
    record.status = 'unknown';
    record.error = err.message;
    store.save();
    log('warn', 'order_unknown', { cid: record.cid, symbol: record.symbol, side: record.side, error: err.message });
    return record;
  }
  if (result.ok) {
    record.status = 'accepted';
    record.orderId = result.order?.id ?? result.receipt?.order_id ?? null;
    record.venueStatus = result.order?.status ?? 'accepted';
    record.error = undefined;
    store.save();
    log('info', 'order_accepted', {
      cid: record.cid, symbol: record.symbol, side: record.side,
      notional: record.notional ?? null, qty: record.qty ?? null,
      orderId: record.orderId, venueStatus: record.venueStatus,
    });
  } else if (result.httpStatus === 409 || result.httpStatus >= 500 || result.httpStatus === 429) {
    record.status = 'unknown';
    record.error = `${result.code}: ${result.message}`;
    store.save();
    log('warn', 'order_deferred', {
      cid: record.cid, symbol: record.symbol, side: record.side,
      httpStatus: result.httpStatus, code: result.code, message: result.message,
    });
  } else {
    record.status = 'refused';
    record.error = `${result.code}: ${result.message}`;
    record.details = result.details ?? null;
    store.save();
    log('warn', 'order_refused', {
      cid: record.cid, symbol: record.symbol, side: record.side,
      notional: record.notional ?? null, qty: record.qty ?? null,
      httpStatus: result.httpStatus, code: result.code, message: result.message, details: result.details ?? null,
    });
  }
  return record;
}

export async function submitOrder(ctx, phase, fields) {
  const record = ctx.store.reserve(fields);
  phase.orders.push(record);
  ctx.store.save();
  if (ctx.cfg.dryRun) {
    record.status = 'dry_run';
    ctx.store.save();
    ctx.log('info', 'order_dry_run', { cid: record.cid, ...fields });
    return record;
  }
  return dispatchRecord(ctx, record);
}

/** Reconcile orders left pending or unknown by a crash or a network failure. */
export async function reconcile(ctx) {
  for (const [date, day] of Object.entries(ctx.store.data.days)) {
    for (const phaseName of PHASES) {
      const phase = day[phaseName];
      if (!phase || !Array.isArray(phase.orders)) continue;
      for (const record of phase.orders) {
        if (record.status !== 'pending' && record.status !== 'unknown') continue;
        if (typeof record.error === 'string' && record.error.startsWith('idempotency_conflict')) {
          record.status = 'conflict';
          ctx.store.save();
          ctx.log('error', 'order_conflict', { date, phase: phaseName, cid: record.cid, symbol: record.symbol });
          continue;
        }
        const found = await ctx.api.findOrder(record.cid).catch(() => null);
        if (found) {
          record.status = 'accepted';
          record.orderId = found.id ?? record.orderId ?? null;
          record.venueStatus = found.status ?? 'accepted';
          record.error = undefined;
          ctx.store.save();
          ctx.log('info', 'order_reconciled', { date, phase: phaseName, cid: record.cid, orderId: record.orderId, venueStatus: record.venueStatus });
          continue;
        }
        await dispatchRecord(ctx, record);
      }
    }
  }
}

async function instrumentAllowsOpen(ctx, symbol) {
  const instrument = await ctx.api.instrument(symbol).catch(() => null);
  if (!instrument) return false;
  if (instrument.status !== 'active') return false;
  if (instrument.close_only === true) return false;
  return true;
}

async function momentumPhase(ctx, date, phase, now) {
  const { cfg, store, log } = ctx;
  if (phase.status) return;

  if (!phase.decision) {
    if (now.minute > PARAMS.momentumWindowEndMinute) {
      phase.status = 'skipped';
      phase.endReason = 'window_missed';
      store.save();
      log('warn', 'momentum_skipped', { date });
      return;
    }
    log('info', 'momentum_deciding', { date, minute: now.minute });
    const { board, missing } = await ctx.data.dailyBoard(UNIVERSE, date);

    // Daily rows can lag the open for a symbol or two; read the 09:30 bar before giving up on them.
    const openless = board.filter((row) => !(row.todayOpen > 0) && row.dv5 >= PARAMS.minDollarVolume5d);
    if (openless.length) {
      const patch = await ctx.data.mapPool(openless.map((row) => row.symbol), (symbol) => ctx.data.intraday(symbol));
      const openBySymbol = new Map();
      for (const item of patch) {
        if (!item.ok) continue;
        const open = openFromIntraday(item.value, date);
        if (open) openBySymbol.set(item.symbol, open);
      }
      for (const row of board) {
        if (!(row.todayOpen > 0) && openBySymbol.has(row.symbol)) row.todayOpen = openBySymbol.get(row.symbol);
      }
    }

    const ranked = pickMomentum(board, UNIVERSE.length);
    if (ranked.poolSize < PARAMS.momentumPicks) throw new Error(`momentum pool too small (${ranked.poolSize})`);
    const chosen = [];
    const skipped = [];
    for (const candidate of ranked.pool) {
      if (chosen.length >= PARAMS.momentumPicks) break;
      if (!(await instrumentAllowsOpen(ctx, candidate.symbol))) {
        skipped.push(candidate.symbol);
        log('warn', 'candidate_not_tradable', { date, phase: 'momentum', symbol: candidate.symbol });
        continue;
      }
      chosen.push(candidate);
    }
    if (chosen.length < PARAMS.momentumPicks) throw new Error(`only ${chosen.length} tradable momentum picks`);

    const book = await readBook(ctx);
    if (!(book.equity > 1000)) throw new Error(`account equity unavailable or too small (${book.equity})`);
    const each = roundMoney(book.equity * PARAMS.momentumWeight);
    phase.decision = {
      at: now.iso,
      atMs: now.ms,
      equity: book.equity,
      longValueAtDecision: roundMoney(book.longValue),
      picks: chosen.map((row) => ({
        symbol: row.symbol, prev5: row.prev5, gap: row.gap, dv5: row.dv5,
        target: Math.min(each, roundMoney(PARAMS.totalExposureCap * book.equity)),
        baseline: 0,
      })),
      runnersUp: ranked.pool.slice(chosen.length, chosen.length + 4).map((row) => row.symbol),
      skippedNotTradable: skipped,
      dailyMissing: missing.length,
    };
    phase.cycles = 0;
    phase.lastCycleMs = 0;
    store.save();
    log('info', 'momentum_decided', {
      date, at: now.iso, equity: roundMoney(book.equity), targetEach: each,
      picks: phase.decision.picks.map((p) => ({ symbol: p.symbol, prev5: Number(p.prev5.toFixed(4)), gap: Number(p.gap.toFixed(4)), dv5: Math.round(p.dv5) })),
      poolSize: ranked.poolSize, dailyMissing: missing.length, skipped,
    });
  }

  if (phase.cycles > 0 && now.ms - phase.lastCycleMs < cfg.cycleGapMs) return;
  phase.cycles += 1;
  phase.lastCycleMs = now.ms;
  const book = await readBook(ctx);
  if (!(book.equity > 0)) {
    store.save();
    return;
  }
  const room = PARAMS.totalExposureCap * book.equity - book.longValue;
  let planned = 0;
  let allCovered = true;
  const tickets = [];
  for (const pick of phase.decision.picks) {
    const held = heldValue(book, pick.symbol) - (pick.baseline || 0);
    const legHeld = Math.max(0, held);
    const notional = ticketSize({
      target: pick.target, heldValue: legHeld, sliceFrac: PARAMS.momentumSlice,
      equity: book.equity, investedValue: book.longValue + planned,
    });
    if (notional > 0) {
      tickets.push({ symbol: pick.symbol, notional });
      planned += notional;
    }
    if (legHeld + notional < pick.target - PARAMS.minTicket) allCovered = false;
  }

  if (tickets.length) {
    let fatal = 0;
    for (const ticket of tickets) {
      const record = await submitOrder(ctx, phase, {
        phase: 'momentum', date, symbol: ticket.symbol, side: 'buy',
        notional: ticket.notional.toFixed(2),
      });
      if (record.status === 'refused' && /insufficient_buying_power|size_cap|close_only|not_listed/.test(record.error || '')) fatal += 1;
      log('info', 'momentum_ticket', {
        date, cycle: phase.cycles, symbol: ticket.symbol, notional: ticket.notional.toFixed(2),
        cid: record.cid, status: record.status, error: record.error ?? null,
      });
    }
    if (fatal) phase.fatalRefusals = (phase.fatalRefusals || 0) + fatal;
  }

  if ((phase.fatalRefusals || 0) >= 3) {
    phase.status = 'done';
    phase.endReason = 'repeated_refusal';
    log('error', 'momentum_aborted', { date, fatalRefusals: phase.fatalRefusals });
  } else if (allCovered) {
    phase.status = 'done';
    phase.endReason = 'target_reached';
    log('info', 'momentum_complete', { date, cycles: phase.cycles, equity: roundMoney(book.equity) });
  } else if (!tickets.length && room < PARAMS.minTicket) {
    phase.status = 'done';
    phase.endReason = 'exposure_cap';
    log('warn', 'momentum_capped', { date, equity: roundMoney(book.equity), longValue: roundMoney(book.longValue) });
  }
  store.save();
}

async function reversalPhase(ctx, date, phase, now) {
  const { cfg, store, log } = ctx;
  if (phase.status) return;

  if (!phase.decision) {
    if (now.minute > PARAMS.reversalWindowEndMinute) {
      phase.status = 'skipped';
      phase.endReason = 'window_missed';
      store.save();
      log('warn', 'reversal_skipped', { date });
      return;
    }
    log('info', 'reversal_deciding', { date, minute: now.minute });
    const { board } = await ctx.data.dailyBoard(UNIVERSE, date);
    const eligible = board
      .filter((row) => row.dv5 >= PARAMS.minDollarVolume5d && row.todayOpen > 0 && row.prevClose > 0)
      .sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    const intraday = await ctx.data.mapPool(eligible.map((row) => row.symbol), (symbol) => ctx.data.intraday(symbol));
    const priceBySymbol = new Map();
    const barMinuteBySymbol = new Map();
    for (const item of intraday) {
      if (!item.ok) continue;
      const bar = completedClose(item.value, PARAMS.reversalDecisionMinute, date);
      if (!bar) continue;
      if (bar.minute < PARAMS.reversalDecisionMinute - 25) continue;
      priceBySymbol.set(item.symbol, bar.close);
      barMinuteBySymbol.set(item.symbol, bar.minute);
    }
    const rows = eligible.map((row) => ({ ...row, priceAt: priceBySymbol.get(row.symbol) ?? null }));
    const ranked = pickReversal(rows, PARAMS.reversalPicks + 8);
    if (!ranked.poolSize) throw new Error('reversal pool is empty (intraday data unavailable?)');
    let chosen = null;
    for (const candidate of ranked.pool) {
      if (!(await instrumentAllowsOpen(ctx, candidate.symbol))) {
        log('warn', 'candidate_not_tradable', { date, phase: 'reversal', symbol: candidate.symbol });
        continue;
      }
      chosen = candidate;
      break;
    }
    if (!chosen) throw new Error('no tradable reversal candidate');
    const book = await readBook(ctx);
    if (!(book.equity > 1000)) throw new Error(`account equity unavailable or too small (${book.equity})`);
    const baseline = heldValue(book, chosen.symbol);
    const target = reversalTarget(book.equity, book.longValue);
    phase.decision = {
      at: now.iso,
      atMs: now.ms,
      equity: book.equity,
      longValueAtDecision: roundMoney(book.longValue),
      picks: [{
        symbol: chosen.symbol, rPrev: chosen.rPrev, priceAt: chosen.priceAt, prevClose: chosen.prevClose,
        dv5: chosen.dv5, target, baseline,
      }],
      barMinute: barMinuteBySymbol.get(chosen.symbol) ?? null,
      poolSize: ranked.poolSize,
      topLosers: ranked.pool.slice(0, 5).map((row) => ({ symbol: row.symbol, rPrev: Number(row.rPrev.toFixed(4)) })),
    };
    phase.cycles = 0;
    phase.lastCycleMs = 0;
    store.save();
    log('info', 'reversal_decided', {
      date, at: now.iso, equity: roundMoney(book.equity), target,
      symbol: chosen.symbol, rPrev: Number(chosen.rPrev.toFixed(4)), priceAt: chosen.priceAt,
      prevClose: chosen.prevClose, dv5: Math.round(chosen.dv5), barMinute: phase.decision.barMinute,
      poolSize: ranked.poolSize, baseline: roundMoney(baseline), topLosers: phase.decision.topLosers,
    });
    if (target < PARAMS.minTicket) {
      phase.status = 'done';
      phase.endReason = 'no_room';
      store.save();
      log('warn', 'reversal_no_room', { date, target, longValue: roundMoney(book.longValue), equity: roundMoney(book.equity) });
      return;
    }
  }

  if (phase.cycles > 0 && now.ms - phase.lastCycleMs < cfg.cycleGapMs) return;
  phase.cycles += 1;
  phase.lastCycleMs = now.ms;
  const book = await readBook(ctx);
  if (!(book.equity > 0)) {
    store.save();
    return;
  }
  const pick = phase.decision.picks[0];
  const legHeld = Math.max(0, heldValue(book, pick.symbol) - (pick.baseline || 0));
  const notional = ticketSize({
    target: pick.target, heldValue: legHeld, sliceFrac: PARAMS.reversalSlice,
    equity: book.equity, investedValue: book.longValue,
  });
  const room = PARAMS.totalExposureCap * book.equity - book.longValue;
  let fatalNow = 0;
  if (notional > 0) {
    const record = await submitOrder(ctx, phase, {
      phase: 'reversal', date, symbol: pick.symbol, side: 'buy', notional: notional.toFixed(2),
    });
    if (record.status === 'refused' && /insufficient_buying_power|size_cap|close_only|not_listed/.test(record.error || '')) fatalNow = 1;
    log('info', 'reversal_ticket', {
      date, cycle: phase.cycles, symbol: pick.symbol, notional: notional.toFixed(2),
      cid: record.cid, status: record.status, error: record.error ?? null,
    });
  }
  if (fatalNow) phase.fatalRefusals = (phase.fatalRefusals || 0) + fatalNow;
  const covered = legHeld + notional >= pick.target - PARAMS.minTicket;
  if ((phase.fatalRefusals || 0) >= 3) {
    phase.status = 'done';
    phase.endReason = 'repeated_refusal';
    log('error', 'reversal_aborted', { date, fatalRefusals: phase.fatalRefusals });
  } else if (covered) {
    phase.status = 'done';
    phase.endReason = 'target_reached';
    log('info', 'reversal_complete', { date, cycles: phase.cycles, equity: roundMoney(book.equity) });
  } else if (!notional && room < PARAMS.minTicket) {
    phase.status = 'done';
    phase.endReason = 'exposure_cap';
    log('warn', 'reversal_capped', { date, equity: roundMoney(book.equity), longValue: roundMoney(book.longValue) });
  }
  store.save();
}

/** Sell every long stock position and wait for the account to go flat. */
export async function runExitPhase(ctx, date, phase, now, label, deadlineMinute) {
  const { cfg, store, log } = ctx;
  if (phase.status === 'done') return;
  if (now.minute > deadlineMinute) {
    phase.status = 'expired';
    store.save();
    log('error', 'exit_deadline_missed', { date, label });
    return;
  }
  if (now.ms - (phase.lastAttemptMs || 0) < CANCEL_WAIT_MS) return;
  phase.lastAttemptMs = now.ms;

  if (!phase.cancelled) {
    try {
      const open = await ctx.api.openOrders();
      const prefix = `mf1.${cfg.commit8}.`;
      const mine = open.filter((order) => order.asset_class === 'stock' && typeof order.client_order_id === 'string' && order.client_order_id.startsWith(prefix));
      for (const order of mine) {
        const result = await ctx.api.cancelOrder(order.id);
        log('info', 'cancel_open_order', { date, label, orderId: order.id, symbol: order.symbol, ok: result.ok, status: result.status });
      }
    } catch (err) {
      log('warn', 'cancel_scan_failed', { date, label, error: err.message });
    }
    phase.cancelled = true;
  }

  const book = await readBook(ctx);
  const longs = book.stockPositions.filter((position) => Number(position.qty) > 0);
  if (!longs.length) {
    phase.status = 'done';
    phase.completedAt = now.iso;
    store.save();
    log('info', 'flat', { date, label, equity: roundMoney(book.equity), cash: book.account?.cash ?? null });
    return;
  }
  for (const position of longs) {
    const qty = qtyString(position.qty);
    if (!qty) continue;
    const record = await submitOrder(ctx, phase, { phase: label, date, symbol: position.symbol, side: 'sell', qty });
    log('info', 'exit_sell', {
      date, label, symbol: position.symbol, qty, marketValue: position.market_value ?? null,
      cid: record.cid, status: record.status, error: record.error ?? null,
    });
  }
  store.save();
}

export async function tick(ctx) {
  const now = utcParts(ctx.clock());
  if (!ctx.cfg.sessions.includes(now.date)) return;
  await reconcile(ctx);
  const day = ctx.store.day(now.date);

  if (now.minute >= PARAMS.cleanupMinute && now.minute < PARAMS.momentumDecisionMinute) {
    const cleanup = ensurePhase(day, 'cleanup');
    if (cleanup.status !== 'done') {
      const book = await readBook(ctx);
      if (!book.stockPositions.length) {
        cleanup.status = 'done';
        cleanup.completedAt = now.iso;
        ctx.store.save();
      } else {
        await runExitPhase(ctx, now.date, cleanup, now, 'cleanup', PARAMS.momentumDecisionMinute - 1);
      }
    }
  }

  if (now.minute >= PARAMS.momentumDecisionMinute && now.minute <= PARAMS.momentumWindowEndMinute) {
    await momentumPhase(ctx, now.date, ensurePhase(day, 'momentum'), now);
  }

  if (now.minute >= PARAMS.reversalDecisionMinute && now.minute <= PARAMS.reversalWindowEndMinute) {
    await reversalPhase(ctx, now.date, ensurePhase(day, 'reversal'), now);
  }

  if (now.minute >= PARAMS.flattenMinute && now.minute <= PARAMS.flattenDeadlineMinute) {
    await runExitPhase(ctx, now.date, ensurePhase(day, 'flatten'), now, 'flatten', PARAMS.flattenDeadlineMinute);
  }
}

function acquireLock(lockFile, log) {
  mkdirSync(dirname(lockFile), { recursive: true });
  if (existsSync(lockFile)) {
    const previous = Number(readFileSync(lockFile, 'utf8').trim());
    if (Number.isInteger(previous) && previous > 0 && previous !== process.pid) {
      let alive = false;
      try {
        process.kill(previous, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (alive) throw new Error(`another bot process holds ${lockFile} (pid ${previous})`);
    }
  }
  writeFileSync(lockFile, String(process.pid));
  const release = () => {
    try {
      if (Number(readFileSync(lockFile, 'utf8').trim()) === process.pid) writeFileSync(lockFile, '0');
    } catch {
      // Nothing to release.
    }
  };
  log('info', 'lock_acquired', { pid: process.pid });
  return release;
}

export async function main() {
  const cfg = loadConfig(process.env);
  const log = makeLogger(cfg);
  const store = new StateStore(cfg.stateFile, cfg.commit8, log);
  store.save();
  const api = new PredictedApi(cfg, log);
  const data = new MarketData(cfg, log);
  const fixedNow = cfg.nowOverride;
  const clock = fixedNow === null ? () => new Date() : () => new Date(fixedNow);
  const ctx = { cfg, log, store, api, data, clock };
  const release = acquireLock(cfg.lockFile, log);
  process.on('exit', release);
  log('info', 'boot', {
    commit8: cfg.commit8, baseUrl: cfg.baseUrl, dryRun: cfg.dryRun, once: cfg.once,
    tickMs: cfg.tickMs, cycleGapMs: cfg.cycleGapMs, sessions: cfg.sessions,
    stateFile: cfg.stateFile, node: process.version, now: clock().toISOString(),
  });
  for (;;) {
    try {
      await tick(ctx);
    } catch (err) {
      log('error', 'tick_failed', { error: err?.message || String(err), code: err?.code ?? null });
    }
    if (cfg.once) break;
    await sleep(cfg.tickMs);
  }
  log('info', 'bye', { now: clock().toISOString() });
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`fatal: ${err?.message || String(err)}`);
    process.exit(1);
  });
}
