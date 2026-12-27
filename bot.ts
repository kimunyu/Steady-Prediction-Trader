// Live prediction-market bot for predicted-predictions-week-01
// (Steady Prediction Trader).
//
// Plain JavaScript in a .ts file, no external dependencies (Node 22.18+
// global fetch, type-stripping runs it directly).
//
// SAFETY MODEL
// - Default is DRY-RUN: signals and planned orders are printed, no order is
//   ever sent, and no API key is needed (the universe is built from
//   Polymarket's public API alone; live mode additionally intersects it
//   with the venue's own open-instrument list).
// - Live trading requires ALL of: LIVE=1, an API key in env
//   (PREDICTED_API_KEY or the starter alias CT_API_KEY), and
//   COMMIT8 = first 8 hex chars of the frozen, submitted commit SHA.
//   The API key is only read from the environment and never logged.
// - Live, only symbols the venue confirms as open, tradable prediction
//   contracts may be ordered. A held position outside the prediction class
//   halts the cycle (out_of_class_fills must stay 0).
// - Every race order is tagged client_order_id = mf1.<commit8>.<seq> with a
//   persistent monotonic seq. No other orders are placed by this bot.
// - Fills are asynchronous: an accepted order is recorded as pending and
//   blocks new orders on that symbol until venue positions reconcile it
//   (or it expires), so a slow fill can never cause a double order.
// - State (seq, day-open equity, peak, round trips, position metadata,
//   pending orders, price samples, symbol->token mapping cache, the day's
//   universe) is a JSON file OUTSIDE the repo (STATE_PATH env), written
//   atomically (tmp + rename). A lock file enforces a single instance.
//   Venue account/positions are reconciled every live cycle and win over
//   local state.
// - Prices come from Polymarket's public API (gamma markets + CLOB books).
//   A contract whose mapping or book cannot be found is skipped that cycle;
//   prices are never guessed.
//
// Usage:
//   node bot.ts --once     one evaluation cycle (dry-run unless LIVE=1)
//   node bot.ts            loop every 15 minutes
//   BOT_OFFLINE=1 node bot.ts --once   no network at all (smoke test)

import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CONFIG,
  buildRaceOrder,
  clientOrderId,
  isPredictionSymbol,
  liveGuard,
  momentumOk,
  pendingBlocks,
  positionExit,
  predictedApiKey,
  qtyForNotional,
  reconcilePending,
  riskGates,
  selectUniverse,
  sellQty,
  shouldAddTranche,
  trancheNotional,
} from "./lib/strategy.mjs";
import {
  attachBooks,
  candidatesFromGamma,
  fetchAccount,
  fetchBooks,
  fetchGammaMarkets,
  fetchPositions,
  fetchPredictionInstruments,
  findContractsBySymbol,
  placeOrder,
  prefilterCandidates,
} from "./lib/client.mjs";

const args = new Set(process.argv.slice(2));
const ONCE = args.has("--once");
const OFFLINE = process.env.BOT_OFFLINE === "1";
const STATE_PATH = resolve(process.env.STATE_PATH || join(process.cwd(), "state.json"));
const LOG_PATH = process.env.LOG_PATH || join(dirname(STATE_PATH), "bot.log.jsonl");
const CYCLE_MS = 15 * 60 * 1000;

const guard = liveGuard(process.env);
const LIVE = guard.live;

// Refuse a half-configured live run before touching the network.
if (process.env.LIVE === "1" && !LIVE) {
  console.error(`[bot] REFUSING live mode: ${guard.problems.join("; ")}`);
  process.exit(2);
}

function log(event, data = {}) {
  const row = { ts: new Date().toISOString(), event, live: LIVE, ...data };
  console.log(JSON.stringify(row));
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, JSON.stringify(row) + "\n");
  } catch {
    // Logging must never kill the bot.
  }
}

// ---------- state ----------

function defaultState() {
  return {
    seq: 0,
    dayUtc: null,
    dayOpenEquity: null,
    peakEquity: null,
    halted: false,
    roundTripsToday: 0,
    roundTripsTotal: 0,
    fillsTagged: 0,
    positionsMeta: {}, // symbol -> { entryPrice, openedAt, tranches, reducedHalfDay }
    pendingOrders: {}, // symbol -> { side, at, clientOrderId, qty, intent, counted }
    priceSamples: {}, // symbol -> [{ t, price }] (15-minute samples, capped)
    mapping: {}, // symbol -> { token, slug, endsAt, volume24hr, cachedAt }
    universe: { dayUtc: null, symbols: [] },
  };
}

function loadState() {
  try {
    return { ...defaultState(), ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, STATE_PATH); // atomic on the same filesystem
}

// Dry-run may persist only its caches (samples/mapping/universe) into the
// state file, never live bookkeeping (seq, equity anchors, pending, meta),
// so a dry-run can never poison a later live run sharing the same file.
function saveDryCache(state) {
  const onDisk = loadState();
  onDisk.priceSamples = state.priceSamples;
  onDisk.mapping = state.mapping;
  onDisk.universe = state.universe;
  saveState(onDisk);
}

// ---------- single-instance lock ----------

const LOCK_PATH = `${STATE_PATH}.lock`;
function acquireLock() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  try {
    writeFileSync(LOCK_PATH, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    try {
      const pid = Number(readFileSync(LOCK_PATH, "utf8"));
      process.kill(pid, 0); // throws if the owner is gone
      log("lock_held", { pid });
      return false;
    } catch {
      writeFileSync(LOCK_PATH, String(process.pid)); // stale lock: take over
      return true;
    }
  }
}
function releaseLock() {
  try {
    if (Number(readFileSync(LOCK_PATH, "utf8")) === process.pid) unlinkSync(LOCK_PATH);
  } catch {}
}
process.on("SIGINT", () => {
  releaseLock();
  process.exit(0);
});
process.on("SIGTERM", () => {
  releaseLock();
  process.exit(0);
});

// ---------- universe & prices ----------

/**
 * Build today's basket: gamma candidates (optionally intersected with the
 * venue's confirmed instruments when live), prefiltered on indicative
 * price/end date, confirmed against real CLOB books, then selectUniverse.
 * Also refreshes the symbol->token mapping cache for everything priced.
 */
async function buildUniverse(state, instruments, now) {
  const markets = await fetchGammaMarkets(5);
  let candidates = candidatesFromGamma(markets);
  if (instruments) {
    candidates = candidates.filter((c) => instruments.has(c.symbol));
  }
  const shortlist = prefilterCandidates(candidates, now, 80);
  const books = await fetchBooks(shortlist.map((c) => c.token));
  const priced = attachBooks(shortlist, books);
  for (const c of priced) {
    state.mapping[c.symbol] = {
      token: c.token,
      slug: c.slug,
      endsAt: c.endsAt,
      volume24hr: c.volume24hr,
      cachedAt: now,
    };
  }
  return selectUniverse(priced, now);
}

/**
 * Books for a set of symbols, using the mapping cache first and looking up
 * unknown symbols among Polymarket's most-traded markets. Symbols whose
 * mapping or book cannot be found are absent from the result (skip them).
 * Returns Map symbol -> { bid, ask, mid, spread }.
 */
async function booksForSymbols(state, symbols, now) {
  const unknown = symbols.filter((s) => !state.mapping[s]?.token);
  if (unknown.length > 0) {
    try {
      const found = await findContractsBySymbol(unknown, 5);
      for (const [symbol, c] of found) {
        state.mapping[symbol] = {
          token: c.token,
          slug: c.slug,
          endsAt: c.endsAt,
          volume24hr: c.volume24hr,
          cachedAt: now,
        };
      }
    } catch (err) {
      log("mapping_lookup_failed", { symbols: unknown, error: String(err?.message ?? err) });
    }
  }
  const known = symbols.filter((s) => state.mapping[s]?.token);
  const books = await fetchBooks(known.map((s) => state.mapping[s].token));
  const out = new Map();
  for (const symbol of known) {
    const book = books.get(String(state.mapping[symbol].token));
    if (book) out.set(symbol, { ...book, spread: book.ask - book.bid });
  }
  return out;
}

function recordSample(state, symbol, price, now) {
  const samples = state.priceSamples[symbol] ?? [];
  const last = samples[samples.length - 1];
  // One sample per cycle at most; cycles are 15 minutes apart.
  if (!last || now - last.t >= 10 * 60 * 1000) {
    samples.push({ t: now, price });
    while (samples.length > 32) samples.shift();
    state.priceSamples[symbol] = samples;
  }
}

// ---------- orders ----------

async function sendOrder(state, order, intent, now) {
  if (!LIVE) {
    log("dry_run_order", { intent, order });
    return { dryRun: true, accepted: false, filledQty: 0 };
  }
  state.seq += 1;
  order.client_order_id = clientOrderId(process.env.COMMIT8, state.seq);
  saveState(state); // persist seq BEFORE sending: ids are never reused
  log("order_send", { intent, order });
  let result;
  try {
    result = await placeOrder(predictedApiKey(process.env), order);
  } catch (err) {
    // Unknown whether the venue took it: park it as pending so we never
    // double-order this symbol while the truth is unclear.
    state.pendingOrders[order.symbol] = {
      side: order.side,
      at: now,
      clientOrderId: order.client_order_id,
      qty: order.qty,
      intent,
      counted: false,
      unknown: true,
    };
    saveState(state);
    log("order_error_pending", {
      intent,
      client_order_id: order.client_order_id,
      error: String(err?.message ?? err),
    });
    return { dryRun: false, accepted: false, filledQty: 0, error: err };
  }
  const filledQty = Number(result?.order?.filled_qty ?? 0);
  state.pendingOrders[order.symbol] = {
    side: order.side,
    at: now,
    clientOrderId: order.client_order_id,
    qty: order.qty,
    intent,
    counted: filledQty > 0,
  };
  if (filledQty > 0) state.fillsTagged += 1;
  saveState(state);
  log("order_result", {
    intent,
    client_order_id: order.client_order_id,
    status: result?.order?.status ?? null,
    filled_qty: result?.order?.filled_qty ?? null,
    fees: result?.order?.fees ?? null,
  });
  return { dryRun: false, accepted: true, filledQty, result };
}

// ---------- one cycle ----------

async function cycle(state) {
  const nowDate = new Date();
  const now = nowDate.getTime();
  const dayUtc = nowDate.toISOString().slice(0, 10);

  if (OFFLINE) {
    log("offline_cycle", {
      note:
        "BOT_OFFLINE=1: no market data fetched, no orders. " +
        (LIVE ? "Live prerequisites present." : `Dry-run; missing for live: ${guard.problems.join("; ")}`),
    });
    return;
  }

  // Equity + positions: venue is authoritative when live; dry-run assumes a
  // flat paper account (PAPER_EQUITY overrides the $100k default) and builds
  // its universe from Polymarket alone, since instruments need a key.
  let equity = Number(process.env.PAPER_EQUITY || 100000);
  let positions = []; // { symbol, qty, qtyText, entryPrice }
  let instruments = null;

  if (LIVE) {
    const apiKey = predictedApiKey(process.env);
    instruments = await fetchPredictionInstruments(apiKey);
    const account = await fetchAccount(apiKey);
    equity = Number(account.equity);
    if (!(equity > 0)) throw new Error("venue equity unavailable or non-positive");
    for (const p of await fetchPositions(apiKey)) {
      const qty = Number(p.qty);
      if (!qty) continue;
      if (!isPredictionSymbol(p.symbol) || (p.asset_class && p.asset_class !== "prediction")) {
        log("halt_foreign_position", { symbol: p.symbol, asset_class: p.asset_class ?? null, qty: p.qty });
        return; // out-of-class risk: a human must look before we trade
      }
      positions.push({
        symbol: p.symbol,
        qty,
        qtyText: String(p.qty),
        entryPrice: Number(p.avg_cost),
      });
      if (!state.positionsMeta[p.symbol]) {
        state.positionsMeta[p.symbol] = {
          entryPrice: Number(p.avg_cost),
          openedAt: nowDate.toISOString(),
          tranches: 1,
          reducedHalfDay: null,
        };
      }
    }
  }

  // Reconcile pending orders against venue positions (async fills). A buy
  // that now shows as held / a sell that now shows as flat has filled:
  // count the fill and, for a full-close sell, the round trip. An expired
  // pending with no position change is logged and cleared for a retry.
  if (LIVE) {
    const heldQty = new Map(positions.map((p) => [p.symbol, p.qty]));
    const { cleared, pending } = reconcilePending(state.pendingOrders, heldQty, now);
    state.pendingOrders = pending;
    for (const { symbol, pending: p, outcome } of cleared) {
      log("pending_reconciled", { symbol, side: p.side, outcome, clientOrderId: p.clientOrderId });
      if (outcome === "filled" && !p.counted) state.fillsTagged += 1;
      if (outcome === "filled" && p.side === "sell" && p.fullClose) {
        state.roundTripsToday += 1;
        state.roundTripsTotal += 1;
        delete state.positionsMeta[symbol];
      }
      if (outcome === "expired" && p.side === "buy" && !heldQty.has(symbol)) {
        // The intended position never appeared; drop its metadata so a
        // retry starts clean. (If it fills late, venue reconcile rebuilds
        // metadata next cycle and pendingBlocks no longer applies — the
        // position is then managed as a normal holding.)
        delete state.positionsMeta[symbol];
      }
    }
    for (const symbol of Object.keys(state.positionsMeta)) {
      if (!positions.some((p) => p.symbol === symbol) && !state.pendingOrders[symbol]) {
        delete state.positionsMeta[symbol];
      }
    }
  }

  // Day rollover (UTC splits are what the scorer uses).
  if (state.dayUtc !== dayUtc) {
    state.dayUtc = dayUtc;
    state.dayOpenEquity = equity;
    state.roundTripsToday = 0;
  }
  if (state.dayOpenEquity == null) state.dayOpenEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

  const gates = riskGates({
    now,
    equity,
    dayOpenEquity: state.dayOpenEquity,
    peakEquity: state.peakEquity,
    roundTripsToday: state.roundTripsToday,
    roundTripsTotal: state.roundTripsTotal,
    halted: state.halted,
  });
  if (gates.halted) state.halted = true;
  log("risk_gates", { equity, ...gates });

  // Universe: picked once per UTC day; held contracts are always managed
  // even after they rotate out of the basket.
  let universe = [];
  if (state.universe.dayUtc === dayUtc && state.universe.symbols.length > 0) {
    universe = state.universe.symbols;
  } else {
    try {
      const picks = await buildUniverse(state, instruments, now);
      universe = picks.map((c) => c.symbol);
      state.universe = { dayUtc, symbols: universe };
      log("universe_picked", {
        count: picks.length,
        picks: picks.map((c) => ({
          symbol: c.symbol,
          mid: Number(c.mid.toFixed(4)),
          spread: Number(c.spread.toFixed(4)),
          volume24hr: Math.round(c.volume24hr),
          endsAt: new Date(c.endsAt).toISOString(),
        })),
        venueConfirmed: Boolean(instruments),
      });
    } catch (err) {
      log("universe_failed", { error: String(err?.message ?? err) });
      universe = state.universe.symbols ?? [];
    }
  }

  const watchSymbols = [...new Set([...universe, ...positions.map((p) => p.symbol)])];
  let books = new Map();
  try {
    books = await booksForSymbols(state, watchSymbols, now);
  } catch (err) {
    log("books_failed", { error: String(err?.message ?? err) });
  }
  for (const symbol of watchSymbols) {
    const book = books.get(symbol);
    if (!book) {
      log("no_price_skip", { symbol, held: positions.some((p) => p.symbol === symbol) });
      continue;
    }
    recordSample(state, symbol, book.mid, now);
    log("signal", {
      symbol,
      bid: book.bid,
      ask: book.ask,
      mid: Number(book.mid.toFixed(4)),
      spread: Number(book.spread.toFixed(4)),
      held: positions.some((p) => p.symbol === symbol),
      momentum: momentumOk(state.priceSamples[symbol], book.mid),
    });
  }

  const grossValue = () =>
    positions.reduce((sum, p) => {
      const book = books.get(p.symbol);
      return sum + (book ? p.qty * book.mid : p.qty * (p.entryPrice || 0));
    }, 0);

  const closePosition = async (pos, fraction, reason) => {
    if (LIVE && pendingBlocks(state.pendingOrders, pos.symbol, now)) {
      log("close_blocked_pending", { symbol: pos.symbol, reason });
      return false;
    }
    const inst = instruments?.get(pos.symbol);
    const qty = sellQty(pos.qty, fraction, {
      qtyIncrement: Number(inst?.qty_increment) || CONFIG.defaultQtyIncrement,
    });
    if (!qty) return false;
    const { accepted } = await sendOrder(
      state,
      buildRaceOrder({ symbol: pos.symbol, side: "sell", qty }),
      `close ${pos.symbol} x${fraction}: ${reason}`,
      now
    );
    if (LIVE && accepted && fraction >= 1 && state.pendingOrders[pos.symbol]) {
      state.pendingOrders[pos.symbol].fullClose = true;
      saveState(state);
    }
    return accepted || !LIVE;
  };

  // Portfolio-level exits first. These need no price: sell the exact held
  // quantity at market. (A held contract with no book can still be sold;
  // the venue prices the fill.)
  if (gates.flatAll) {
    for (const pos of positions) await closePosition(pos, 1, gates.reasons.join(", "));
    positions = positions.filter((p) => pendingBlocks(state.pendingOrders, p.symbol, now) && LIVE);
    if (!LIVE) positions = [];
  } else if (gates.reduceHalf) {
    for (const pos of positions) {
      const meta = state.positionsMeta[pos.symbol];
      if (LIVE && meta && meta.reducedHalfDay === dayUtc) continue;
      if (await closePosition(pos, 0.5, "daily profit lock: reduce half")) {
        if (meta) meta.reducedHalfDay = dayUtc;
      }
    }
  }

  // Per-position exits: stop / take-profit on the Polymarket mid.
  const stillOpen = [];
  for (const pos of positions) {
    const book = books.get(pos.symbol);
    if (!book) {
      stillOpen.push(pos); // no verified price: hold, never guess an exit
      continue;
    }
    const meta = state.positionsMeta[pos.symbol];
    const entryPrice = meta?.entryPrice > 0 ? meta.entryPrice : pos.entryPrice;
    const decision = positionExit({ entryPrice, price: book.mid });
    if (decision.exit) {
      await closePosition(pos, 1, decision.reasons.join(", "));
    } else {
      stillOpen.push(pos);
    }
  }
  positions = stillOpen;

  // Entries and second tranches.
  if (!gates.noNewEntries && !gates.flatAll) {
    // Second tranches first: they only add to proven positions.
    for (const pos of positions) {
      const book = books.get(pos.symbol);
      if (!book) continue;
      if (LIVE && pendingBlocks(state.pendingOrders, pos.symbol, now)) continue;
      const meta = state.positionsMeta[pos.symbol] ?? { entryPrice: pos.entryPrice, tranches: 1 };
      const add = shouldAddTranche({
        entryPrice: meta.entryPrice > 0 ? meta.entryPrice : pos.entryPrice,
        price: book.mid,
        tranches: meta.tranches,
      });
      if (!add.add) continue;
      if (!momentumOk(state.priceSamples[pos.symbol], book.mid).ok) continue;
      const notional = trancheNotional({
        equity,
        positionValue: pos.qty * book.mid,
        grossValue: grossValue(),
        openPositions: positions.length,
        isNew: false,
        tranche: 2,
      });
      if (notional <= 0) continue;
      const inst = instruments?.get(pos.symbol);
      const qty = qtyForNotional(notional, book.ask, {
        minQty: Number(inst?.min_qty) || CONFIG.defaultMinQty,
        qtyIncrement: Number(inst?.qty_increment) || CONFIG.defaultQtyIncrement,
      });
      if (qty <= 0) continue;
      const { accepted } = await sendOrder(
        state,
        buildRaceOrder({ symbol: pos.symbol, side: "buy", qty }),
        `add tranche 2 ${pos.symbol} ~$${notional.toFixed(0)} @ ask ${book.ask}`,
        now
      );
      if (LIVE && accepted) {
        meta.tranches = 2;
        state.positionsMeta[pos.symbol] = meta;
        saveState(state);
      }
    }

    // New basket entries, most liquid first (universe order).
    for (const symbol of universe) {
      if (positions.length >= CONFIG.maxPositions) break;
      if (positions.some((p) => p.symbol === symbol)) continue;
      if (LIVE && pendingBlocks(state.pendingOrders, symbol, now)) continue;
      if (LIVE && instruments && !instruments.has(symbol)) {
        log("skip_unconfirmed_symbol", { symbol });
        continue;
      }
      const book = books.get(symbol);
      if (!book) continue; // no verified price: skip, never guess
      if (book.mid < CONFIG.minPrice || book.mid > CONFIG.maxPrice) {
        log("skip_price_band", { symbol, mid: book.mid });
        continue;
      }
      if (book.spread > CONFIG.maxSpread) {
        log("skip_spread", { symbol, spread: book.spread });
        continue;
      }
      const endsAt = state.mapping[symbol]?.endsAt;
      if (
        endsAt != null &&
        endsAt < Math.max(now + CONFIG.minDaysToEnd * 86_400_000, Date.parse(CONFIG.noEndBefore))
      ) {
        log("skip_end_date", { symbol, endsAt: new Date(endsAt).toISOString() });
        continue;
      }
      const momentum = momentumOk(state.priceSamples[symbol], book.mid);
      if (!momentum.ok) {
        log("skip_momentum", { symbol, mid: book.mid, ma: momentum.ma });
        continue;
      }
      const notional = trancheNotional({
        equity,
        positionValue: 0,
        grossValue: grossValue(),
        openPositions: positions.length,
        isNew: true,
        tranche: 1,
      });
      if (notional <= 0) continue;
      const inst = instruments?.get(symbol);
      const qty = qtyForNotional(notional, book.ask, {
        minQty: Number(inst?.min_qty) || CONFIG.defaultMinQty,
        qtyIncrement: Number(inst?.qty_increment) || CONFIG.defaultQtyIncrement,
      });
      if (qty <= 0) {
        log("skip_below_min_qty", { symbol, notional, ask: book.ask });
        continue;
      }
      const { accepted } = await sendOrder(
        state,
        buildRaceOrder({ symbol, side: "buy", qty }),
        `open ${symbol} ~$${notional.toFixed(0)} @ ask ${book.ask}`,
        now
      );
      // Count intended exposure within this cycle either way, so the basket
      // sizing respects the gross cap even before fills reconcile.
      positions.push({ symbol, qty, qtyText: String(qty), entryPrice: book.ask, intended: true });
      if (LIVE && accepted) {
        state.positionsMeta[symbol] = {
          entryPrice: book.ask,
          openedAt: nowDate.toISOString(),
          tranches: 1,
          reducedHalfDay: null,
        };
        saveState(state);
      }
    }
  }

  if (LIVE) saveState(state);
  else saveDryCache(state);
  log("cycle_done", {
    equity,
    openPositions: positions.map((p) => p.symbol),
    grossValue: Number(grossValue().toFixed(2)),
    fillsTagged: state.fillsTagged,
    roundTripsToday: state.roundTripsToday,
    roundTripsTotal: state.roundTripsTotal,
    pending: Object.keys(state.pendingOrders),
    dryRun: !LIVE,
  });
}

// ---------- main ----------

async function main() {
  if (!acquireLock()) {
    console.error("[bot] another instance holds the lock; exiting");
    process.exit(3);
  }
  try {
    const state = loadState();
    log("start", {
      mode: LIVE ? "live" : "dry-run",
      once: ONCE,
      offline: OFFLINE,
      statePath: STATE_PATH,
      missingForLive: LIVE ? [] : guard.problems,
    });
    await cycle(state);
    while (!ONCE) {
      await new Promise((r) => setTimeout(r, CYCLE_MS));
      await cycle(state);
    }
  } finally {
    releaseLock();
  }
}

main().catch((err) => {
  log("fatal", { error: String(err?.message ?? err) });
  releaseLock();
  process.exit(1);
});
