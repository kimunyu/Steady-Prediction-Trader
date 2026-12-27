// Pure strategy logic for the predicted-predictions-week-01 entry.
// No network, no secrets, no I/O: everything here is unit-testable.
//
// The race is scored by MPPM(gamma = 10) over UTC calendar-day splits, which
// punishes variance hard. Prediction contracts settle at $1 or $0 and are
// paid for in full in cash (no leverage), so the steady play is a diversified
// basket of liquid favourites (price 0.70-0.95) held in small tranches:
// most days the basket drifts a little towards $1, and no single contract
// resolving against us can move the day much.

import { createHash } from "node:crypto";

export const CONFIG = Object.freeze({
  slug: "predicted-predictions-week-01",
  // Universe: liquid favourites only, one side per event.
  minPrice: 0.7, // favourite band, lower edge
  maxPrice: 0.95, // never chase above this on entry
  addMaxPrice: 0.96, // second tranche only at or below this
  maxSpread: 0.03,
  minDaysToEnd: 8, // contract must end at least this far out...
  noEndBefore: "2027-01-10T00:00:00Z", // ...and never before this date
  maxPositions: 12,
  targetPositions: 10, // initial basket size goal (>= 10 fills needed)
  // Sizing: 3% of equity first tranche, +2% second, hard caps below.
  tranche1Pct: 0.03,
  tranche2Pct: 0.02,
  maxPerContractPct: 0.05,
  maxGrossPct: 0.36,
  addMinGain: 0.02, // second tranche only after +0.02 in our favour
  // Exits.
  stopDrop: 0.07, // sell if price falls 0.07 below entry...
  stopFloor: 0.6, // ...or below 0.60 outright
  takeProfitPrice: 0.98, // at 0.98 the remaining upside is not worth it
  takeProfitGain: 0.1, // or +0.10 above entry, whichever comes first
  // Portfolio risk (UTC day splits are what the scorer uses).
  dailyLossPct: 0.0035, // -0.35% on the day: flat, done for the day
  dailyProfitReducePct: 0.005, // +0.5% on the day: halve positions
  dailyProfitFlatPct: 0.008, // +0.8% on the day: flat for the day
  maxDrawdownPct: 0.008, // -0.8% from peak: halt for the window
  maxRoundTripsPerDay: 4,
  maxRoundTripsTotal: 16,
  noNewEntryAfter: "2027-01-02T12:00:00Z",
  flatBy: "2027-01-02T20:00:00Z",
  deadline: "2027-01-02T23:47:00Z",
  // Venue contract defaults (confirmed per-instrument when live).
  defaultMinQty: 5,
  defaultQtyIncrement: 0.01,
  // A pending (accepted, not yet reconciled) order blocks new orders on the
  // same symbol for this long; fills on predicted.gg are asynchronous.
  pendingBlockMs: 45 * 60 * 1000,
});

const DAY_MS = 86_400_000;
// Float guard: 0.85 - 0.78 is 0.069999... in binary, but it IS a 0.07 drop.
const EPS = 1e-9;

// ---------- symbols ----------

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * market slug the way the official starter builds it (the venue API does not
 * send the Polymarket token id, so contracts are found by this name).
 * Long slugs are truncated with a hash suffix so the symbol fits 64 chars.
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash("sha256")
      .update(`${name}:${token}`)
      .digest("hex")
      .slice(0, 8)
      .toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, "")}_${hash}`;
  }
  return name + suffix;
}

export function isPredictionSymbol(symbol) {
  return typeof symbol === "string" && /_(YES|NO)\.POLYMARKET$/.test(symbol);
}

/** Event identity of a contract symbol: both sides share one event key. */
export function eventKey(symbol) {
  return String(symbol ?? "").replace(/_(YES|NO)\.POLYMARKET$/, "");
}

// ---------- universe selection ----------

/**
 * Pick the tradable basket from priced candidates.
 * candidate: { symbol, token, slug, side, volume24hr, endsAt (ms),
 *              bid, ask, mid }
 * Filters: prediction symbol, favourite band, tight spread, end date at
 * least CONFIG.minDaysToEnd out and not before CONFIG.noEndBefore. One side
 * per event (the favourite = higher mid). Most liquid first, capped at
 * CONFIG.maxPositions. Candidates without a real book (bid/ask) are dropped:
 * a price we cannot verify is a price we do not trade on.
 */
export function selectUniverse(candidates, now = Date.now()) {
  const earliestEnd = Math.max(now + CONFIG.minDaysToEnd * DAY_MS, Date.parse(CONFIG.noEndBefore));
  const byEvent = new Map();
  for (const c of candidates ?? []) {
    if (!c || !isPredictionSymbol(c.symbol)) continue;
    const { bid, ask } = c;
    if (!(bid > 0) || !(ask > 0) || ask < bid) continue;
    const mid = c.mid ?? (bid + ask) / 2;
    if (mid < CONFIG.minPrice || mid > CONFIG.maxPrice) continue;
    if (ask - bid > CONFIG.maxSpread) continue;
    if (!(c.endsAt >= earliestEnd)) continue;
    const key = eventKey(c.symbol);
    const prev = byEvent.get(key);
    if (!prev || mid > prev.mid) byEvent.set(key, { ...c, mid, spread: ask - bid });
  }
  return [...byEvent.values()]
    .sort((a, b) => (b.volume24hr ?? 0) - (a.volume24hr ?? 0))
    .slice(0, CONFIG.maxPositions);
}

// ---------- momentum ----------

/**
 * Short-momentum entry filter over the bot's own 15-minute price samples.
 * Entry is allowed when the price is at/above the short moving average
 * (mean of the last up-to-8 samples, ~2h) or the tape is flat; a price
 * falling through its average blocks the entry. With fewer than two samples
 * there is no tape to disagree with, so entry is allowed (this is what lets
 * the initial basket reach >= 10 fills on day one).
 * samples: [{ t, price }] oldest first.
 */
export function momentumOk(samples, price) {
  const prices = (samples ?? []).map((s) => s.price).filter((p) => p > 0);
  if (!(price > 0)) return { ok: false, ma: null, reasons: ["no price"] };
  if (prices.length < 2) return { ok: true, ma: null, reasons: ["no tape yet"] };
  const window = prices.slice(-8);
  const ma = window.reduce((a, b) => a + b, 0) / window.length;
  const ok = price >= ma - 0.002; // flat counts as not fighting us
  return {
    ok,
    ma,
    reasons: [ok ? "price >= short MA" : "price below short MA (falling)"],
  };
}

// ---------- sizing ----------

/**
 * Notional (USD) for the next tranche on one contract, honouring the
 * per-contract cap, the gross cap and the max-positions rule.
 * input: { equity, positionValue, grossValue, openPositions, isNew, tranche }
 * tranche is 1 (3% of equity) or 2 (+2%). Returns 0 when nothing fits.
 */
export function trancheNotional(input) {
  const {
    equity,
    positionValue = 0,
    grossValue = 0,
    openPositions = 0,
    isNew,
    tranche = 1,
  } = input;
  if (!(equity > 0)) return 0;
  if (isNew && openPositions >= CONFIG.maxPositions) return 0;
  const want = (tranche === 2 ? CONFIG.tranche2Pct : CONFIG.tranche1Pct) * equity;
  const perRoom = CONFIG.maxPerContractPct * equity - Math.abs(positionValue);
  const grossRoom = CONFIG.maxGrossPct * equity - Math.abs(grossValue);
  const notional = Math.min(want, perRoom, grossRoom);
  // Dust guard: below 0.5% of equity the spread/fees eat the idea.
  return notional >= 0.005 * equity ? notional : 0;
}

/**
 * Contract quantity for a USD notional at `price`, floored to the venue
 * qty_increment and respecting min_qty. Returns 0 when the floored quantity
 * would be below min_qty (never round up into a bigger position).
 */
export function qtyForNotional(notional, price, { minQty = CONFIG.defaultMinQty, qtyIncrement = CONFIG.defaultQtyIncrement } = {}) {
  if (!(notional > 0) || !(price > 0)) return 0;
  const inc = qtyIncrement > 0 ? qtyIncrement : CONFIG.defaultQtyIncrement;
  const steps = Math.floor(notional / price / inc + 1e-9);
  const qty = Number((steps * inc).toFixed(10));
  return qty >= minQty ? qty : 0;
}

/**
 * Quantity to sell for a fraction of a held position. A full close sends the
 * exact held quantity; a partial close floors to qty_increment. Returns the
 * quantity as a decimal string, or null when nothing sensible can be sent.
 */
export function sellQty(qtyHeld, fraction, { qtyIncrement = CONFIG.defaultQtyIncrement } = {}) {
  if (!(qtyHeld > 0) || !(fraction > 0)) return null;
  if (fraction >= 1) return String(Number(qtyHeld.toFixed(10)));
  const inc = qtyIncrement > 0 ? qtyIncrement : CONFIG.defaultQtyIncrement;
  const steps = Math.floor((qtyHeld * fraction) / inc + 1e-9);
  const qty = Number((steps * inc).toFixed(10));
  return qty > 0 ? String(qty) : null;
}

/** Second tranche: only after +0.02 in our favour and price still <= 0.96. */
export function shouldAddTranche({ entryPrice, price, tranches }) {
  if (!(entryPrice > 0) || !(price > 0)) return { add: false, reasons: ["insufficient data"] };
  if ((tranches ?? 1) >= 2) return { add: false, reasons: ["already two tranches"] };
  if (price > CONFIG.addMaxPrice) return { add: false, reasons: ["price above 0.96"] };
  if (price - entryPrice < CONFIG.addMinGain - EPS) {
    return { add: false, reasons: ["gain below +0.02"] };
  }
  return { add: true, reasons: ["gain >= +0.02 and price <= 0.96"] };
}

// ---------- per-position exit ----------

/**
 * Stop / take-profit for one held contract.
 * input: { entryPrice, price }
 */
export function positionExit({ entryPrice, price }) {
  if (!(entryPrice > 0) || !(price > 0)) {
    return { exit: false, reasons: ["insufficient data"] };
  }
  if (price >= CONFIG.takeProfitPrice) {
    return { exit: true, reasons: ["take profit: price >= 0.98"] };
  }
  if (price - entryPrice >= CONFIG.takeProfitGain - EPS) {
    return { exit: true, reasons: ["take profit: gain >= +0.10"] };
  }
  if (price < CONFIG.stopFloor) {
    return { exit: true, reasons: ["stop: price below 0.60"] };
  }
  if (entryPrice - price >= CONFIG.stopDrop - EPS) {
    return { exit: true, reasons: ["stop: fell >= 0.07 from entry"] };
  }
  return { exit: false, reasons: [] };
}

// ---------- portfolio-level risk gates ----------

/**
 * Daily / window risk gates.
 * input: { now (Date|ms), equity, dayOpenEquity, peakEquity,
 *          roundTripsToday, roundTripsTotal, halted }
 */
export function riskGates(input) {
  const now = input.now instanceof Date ? input.now.getTime() : input.now;
  const { equity, dayOpenEquity, peakEquity } = input;
  const dayPnlPct = dayOpenEquity > 0 ? equity / dayOpenEquity - 1 : 0;
  const drawdownPct = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  const reasons = [];

  let flatAll = false;
  let noNewEntries = false;
  let reduceHalf = false;
  let halted = Boolean(input.halted);

  if (now >= Date.parse(CONFIG.flatBy)) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("flat-by time reached");
  } else if (now >= Date.parse(CONFIG.noNewEntryAfter)) {
    noNewEntries = true;
    reasons.push("no new entries after 2027-01-02T12:00Z");
  }
  if (dayPnlPct <= -CONFIG.dailyLossPct + EPS) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("daily loss limit hit");
  }
  if (dayPnlPct >= CONFIG.dailyProfitFlatPct - EPS) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("daily profit lock (flat)");
  } else if (dayPnlPct >= CONFIG.dailyProfitReducePct - EPS) {
    reduceHalf = true;
    reasons.push("daily profit lock (reduce half)");
  }
  if (drawdownPct <= -CONFIG.maxDrawdownPct + EPS) {
    flatAll = true;
    noNewEntries = true;
    halted = true;
    reasons.push("max drawdown halt");
  }
  if ((input.roundTripsToday ?? 0) >= CONFIG.maxRoundTripsPerDay) {
    noNewEntries = true;
    reasons.push("daily round-trip cap");
  }
  if ((input.roundTripsTotal ?? 0) >= CONFIG.maxRoundTripsTotal) {
    noNewEntries = true;
    reasons.push("total round-trip cap");
  }
  if (halted) noNewEntries = true;

  return { flatAll, noNewEntries, reduceHalf, halted, dayPnlPct, drawdownPct, reasons };
}

// ---------- pending orders (async fills) ----------

/**
 * A pending order blocks any new order on the same symbol until it is
 * reconciled against venue positions or expires. Market orders on
 * predicted.gg are accepted first and fill asynchronously, so without this
 * the next cycle could double-order a position that is about to appear.
 * pending: { [symbol]: { side, at, clientOrderId, ... } }
 */
export function pendingBlocks(pending, symbol, now = Date.now()) {
  const p = pending?.[symbol];
  if (!p) return false;
  return now - p.at < CONFIG.pendingBlockMs;
}

/**
 * Reconcile pending orders against venue positions.
 * heldQty: Map symbol -> qty (>0 when held).
 * Returns { cleared: [{symbol, pending, outcome}], pending: {...} } where
 * outcome is "filled" (buy now held / sell now flat) or "expired" (block
 * window passed with no matching position change; the caller logs it and
 * may retry with a fresh seq). A pending order inside its block window with
 * no position change yet stays pending.
 */
export function reconcilePending(pending, heldQty, now = Date.now()) {
  const cleared = [];
  const still = {};
  for (const [symbol, p] of Object.entries(pending ?? {})) {
    const held = (heldQty.get(symbol) ?? 0) > 0;
    const filled = p.side === "buy" ? held : !held;
    if (filled) {
      cleared.push({ symbol, pending: p, outcome: "filled" });
    } else if (now - p.at >= CONFIG.pendingBlockMs) {
      cleared.push({ symbol, pending: p, outcome: "expired" });
    } else {
      still[symbol] = p;
    }
  }
  return { cleared, pending: still };
}

// ---------- order shape ----------

/**
 * Race order for a prediction contract, in the exact shape the official
 * starter sends: market, gtc, asset_class "prediction", qty as a decimal
 * string. client_order_id is filled in by the caller (mf1.<commit8>.<seq>
 * when live; a dry-run placeholder otherwise). No position_effect: the
 * starter does not send one for this class.
 */
export function buildRaceOrder({ symbol, side, qty }) {
  if (!isPredictionSymbol(symbol)) {
    throw new Error(`refusing non-prediction symbol: ${symbol}`);
  }
  if (side !== "buy" && side !== "sell") throw new Error(`bad side: ${side}`);
  if (!(Number(qty) > 0)) throw new Error(`bad qty: ${qty}`);
  return {
    client_order_id: "dry-run",
    symbol,
    asset_class: "prediction",
    side,
    type: "market",
    qty: String(qty),
    time_in_force: "gtc",
  };
}

// ---------- order ids & bind nonce ----------

export function isValidCommit8(commit8) {
  return typeof commit8 === "string" && /^[0-9a-f]{8}$/.test(commit8);
}

/** Race order tag: mf1.<commit8>.<seq>. Throws on a bad commit8/seq. */
export function clientOrderId(commit8, seq) {
  if (!isValidCommit8(commit8)) throw new Error("COMMIT8 must be 8 lowercase hex chars");
  if (!Number.isInteger(seq) || seq < 1) throw new Error("seq must be a positive integer");
  return `mf1.${commit8}.${seq}`;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, unpadded. */
export function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce, exactly as the official starter computes it:
 *   "mf1:" + lowercase_unpadded_rfc4648_base32(
 *     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")
 *   ).slice(0, 40)
 */
export function bindNonce(slug, makefunAccountId, agentId) {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("slug, makefunAccountId and agentId are all required");
  }
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest.subarray(0, 25))}`;
}

const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/**
 * Bind order parameters, defaulting exactly to the official starter: one
 * far-below-touch resting BTC-USD limit buy (asset_class "crypto",
 * qty "0.0001", limit_price "1", time_in_force "gtc") carrying the bind
 * nonce. It never fills, so it adds no fill and no out-of-class fill.
 * A BTC-USD limit at or above 1000 is refused unless BIND_ALLOW_HIGH_LIMIT=1.
 */
export function buildBindOrder(env, nonce) {
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce ?? "")) {
    throw new Error("bind nonce must match mf1:<40 base32 chars>");
  }
  const symbol = env.BIND_SYMBOL?.trim() || "BTC-USD";
  const assetClass = env.BIND_ASSET_CLASS?.trim() || "crypto";
  const qty = env.BIND_QTY?.trim() || "0.0001";
  const limitPrice = env.BIND_LIMIT_PRICE?.trim() || "1";
  const timeInForce = env.BIND_TIME_IN_FORCE?.trim() || "gtc";
  if (!DECIMAL_RE.test(qty) || Number(qty) <= 0) {
    throw new Error("BIND_QTY must be a positive decimal string");
  }
  if (!DECIMAL_RE.test(limitPrice) || Number(limitPrice) <= 0) {
    throw new Error("BIND_LIMIT_PRICE must be a positive decimal string");
  }
  if (symbol === "BTC-USD" && Number(limitPrice) >= 1000 && env.BIND_ALLOW_HIGH_LIMIT !== "1") {
    throw new Error(
      "refusing BTC-USD bind limit_price >= 1000: the bind order must rest " +
        "far below the touch and never fill (set BIND_ALLOW_HIGH_LIMIT=1 " +
        "only if you really mean it)"
    );
  }
  return {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: "buy",
    type: "limit",
    qty,
    limit_price: limitPrice,
    time_in_force: timeInForce,
  };
}

/** API key from env: PREDICTED_API_KEY, or the starter's CT_API_KEY alias. */
export function predictedApiKey(env) {
  return env.PREDICTED_API_KEY?.trim() || env.CT_API_KEY?.trim() || null;
}

// ---------- live-mode guard ----------

/**
 * Live trading is refused unless every prerequisite is present. Pure and
 * testable: pass the env-like object in.
 */
export function liveGuard(env) {
  const problems = [];
  if (env.LIVE !== "1") problems.push("LIVE=1 not set (dry-run)");
  if (!predictedApiKey(env)) problems.push("PREDICTED_API_KEY (or CT_API_KEY) not set");
  if (!isValidCommit8(env.COMMIT8 ?? "")) {
    problems.push("COMMIT8 missing or not 8 lowercase hex chars");
  }
  return { live: problems.length === 0, problems };
}
