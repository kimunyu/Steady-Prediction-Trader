// Unit tests for the prediction-market strategy + Polymarket parsing.
// node:test, no network, no secrets.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONFIG,
  bindNonce,
  buildBindOrder,
  buildRaceOrder,
  clientOrderId,
  contractSymbol,
  eventKey,
  isPredictionSymbol,
  liveGuard,
  momentumOk,
  pendingBlocks,
  positionExit,
  qtyForNotional,
  reconcilePending,
  riskGates,
  selectUniverse,
  sellQty,
  shouldAddTranche,
  trancheNotional,
} from "../lib/strategy.mjs";
import { attachBooks, candidatesFromGamma, prefilterCandidates } from "../lib/client.mjs";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const FAR_END = Date.parse("2027-02-01T00:00:00Z");

function candidate(overrides = {}) {
  return {
    symbol: "WILL_IT_RAIN_YES.POLYMARKET",
    token: "111",
    slug: "will-it-rain",
    side: "YES",
    volume24hr: 100_000,
    endsAt: FAR_END,
    bid: 0.8,
    ask: 0.82,
    mid: 0.81,
    ...overrides,
  };
}

// ---------- universe filter ----------

test("selectUniverse keeps liquid favourites in band with tight spread", () => {
  const picks = selectUniverse([candidate()], NOW);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].symbol, "WILL_IT_RAIN_YES.POLYMARKET");
});

test("selectUniverse rejects out-of-band, wide-spread, soon-ending, bookless", () => {
  const cases = [
    candidate({ symbol: "A_YES.POLYMARKET", bid: 0.5, ask: 0.52, mid: 0.51 }), // too cheap
    candidate({ symbol: "B_YES.POLYMARKET", bid: 0.96, ask: 0.97, mid: 0.965 }), // chase zone
    candidate({ symbol: "C_YES.POLYMARKET", bid: 0.78, ask: 0.83, mid: 0.805 }), // spread 0.05
    candidate({ symbol: "D_YES.POLYMARKET", endsAt: Date.parse("2027-01-05T00:00:00Z") }), // ends < 2027-01-10
    candidate({ symbol: "E_YES.POLYMARKET", endsAt: NOW + 7 * 86_400_000 }), // < 8 days out
    candidate({ symbol: "F_YES.POLYMARKET", bid: 0, ask: 0, mid: 0 }), // no book
    candidate({ symbol: "BTC-PERP.HYPERLIQUID" }), // wrong class
  ];
  assert.equal(selectUniverse(cases, NOW).length, 0);
});

test("selectUniverse takes one side per event: the favourite", () => {
  const yes = candidate({ bid: 0.8, ask: 0.82, mid: 0.81 });
  const no = candidate({
    symbol: "WILL_IT_RAIN_NO.POLYMARKET",
    side: "NO",
    token: "222",
    bid: 0.18,
    ask: 0.2,
    mid: 0.19,
  });
  const picks = selectUniverse([no, yes], NOW);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].side, "YES");
});

test("selectUniverse sorts by volume and caps at maxPositions", () => {
  const many = Array.from({ length: 20 }, (_, i) =>
    candidate({
      symbol: `EVENT_${i}_YES.POLYMARKET`,
      slug: `event-${i}`,
      token: String(1000 + i),
      volume24hr: i * 1000,
    })
  );
  const picks = selectUniverse(many, NOW);
  assert.equal(picks.length, CONFIG.maxPositions);
  assert.equal(picks[0].volume24hr, 19_000);
  assert.ok(picks[0].volume24hr > picks[picks.length - 1].volume24hr);
});

// ---------- momentum ----------

test("momentumOk allows entry with no tape (initial basket)", () => {
  assert.equal(momentumOk([], 0.8).ok, true);
  assert.equal(momentumOk([{ t: NOW, price: 0.8 }], 0.8).ok, true);
});

test("momentumOk blocks a price falling through its short MA", () => {
  const samples = [0.86, 0.85, 0.84, 0.83].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(samples, 0.8).ok, false);
});

test("momentumOk allows flat or rising tape", () => {
  const flat = [0.81, 0.81, 0.81].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(flat, 0.81).ok, true);
  const rising = [0.78, 0.79, 0.8].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(rising, 0.81).ok, true);
});

// ---------- sizing ----------

test("trancheNotional: 3% first, 2% second", () => {
  const base = { equity: 100_000, positionValue: 0, grossValue: 0, openPositions: 0, isNew: true };
  assert.equal(trancheNotional({ ...base, tranche: 1 }), 3_000);
  assert.equal(
    trancheNotional({ ...base, isNew: false, positionValue: 3_000, grossValue: 3_000, tranche: 2 }),
    2_000
  );
});

test("trancheNotional honours per-contract and gross caps", () => {
  // Per-contract cap 5%: already at 4.5% -> only 0.5% room.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 4_500, grossValue: 4_500, openPositions: 1, isNew: false, tranche: 2 }),
    500
  );
  // Gross cap 36%: at 35% -> 1% room, below the 3% want but above dust.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 35_000, openPositions: 11, isNew: true, tranche: 1 }),
    1_000
  );
  // Gross full -> 0.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 36_000, openPositions: 12, isNew: false, tranche: 2 }),
    0
  );
});

test("trancheNotional refuses a 13th position", () => {
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 0, openPositions: 12, isNew: true, tranche: 1 }),
    0
  );
});

test("initial basket fits the gross cap: 12 x 3% = 36%", () => {
  let gross = 0;
  for (let i = 0; i < 12; i++) {
    const n = trancheNotional({
      equity: 100_000,
      positionValue: 0,
      grossValue: gross,
      openPositions: i,
      isNew: true,
      tranche: 1,
    });
    assert.equal(n, 3_000);
    gross += n;
  }
  assert.equal(gross, 36_000);
});

test("qtyForNotional floors to increment and respects min_qty", () => {
  assert.equal(qtyForNotional(3_000, 0.82), 3658.53); // floor(3658.536..)
  assert.equal(qtyForNotional(3, 0.8), 0); // 3.75 contracts < min 5
  assert.equal(qtyForNotional(4, 0.8), 5); // exactly min
  assert.equal(qtyForNotional(0, 0.8), 0);
  assert.equal(qtyForNotional(3_000, 0), 0);
});

test("sellQty: full close exact, partial floored", () => {
  assert.equal(sellQty(3658.53, 1), "3658.53");
  assert.equal(sellQty(3658.53, 0.5), "1829.26");
  assert.equal(sellQty(0, 1), null);
});

// ---------- exits & adds ----------

test("positionExit stop: -0.07 from entry or below 0.60", () => {
  assert.equal(positionExit({ entryPrice: 0.85, price: 0.78 }).exit, true);
  assert.equal(positionExit({ entryPrice: 0.65, price: 0.59 }).exit, true);
  assert.equal(positionExit({ entryPrice: 0.85, price: 0.8 }).exit, false);
});

test("positionExit take profit: 0.98 or +0.10", () => {
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.98 }).exit, true);
  assert.equal(positionExit({ entryPrice: 0.75, price: 0.85 }).exit, true);
  assert.equal(positionExit({ entryPrice: 0.75, price: 0.84 }).exit, false);
});

test("shouldAddTranche needs +0.02, price <= 0.96, one add only", () => {
  assert.equal(shouldAddTranche({ entryPrice: 0.8, price: 0.82, tranches: 1 }).add, true);
  assert.equal(shouldAddTranche({ entryPrice: 0.8, price: 0.81, tranches: 1 }).add, false);
  assert.equal(shouldAddTranche({ entryPrice: 0.94, price: 0.97, tranches: 1 }).add, false);
  assert.equal(shouldAddTranche({ entryPrice: 0.8, price: 0.85, tranches: 2 }).add, false);
});

// ---------- risk gates ----------

const gateBase = {
  now: NOW,
  equity: 100_000,
  dayOpenEquity: 100_000,
  peakEquity: 100_000,
  roundTripsToday: 0,
  roundTripsTotal: 0,
  halted: false,
};

test("riskGates: quiet day allows entries", () => {
  const g = riskGates(gateBase);
  assert.equal(g.flatAll, false);
  assert.equal(g.noNewEntries, false);
});

test("riskGates: daily loss -0.35% flattens", () => {
  const g = riskGates({ ...gateBase, equity: 99_650 });
  assert.equal(g.flatAll, true);
  assert.equal(g.noNewEntries, true);
});

test("riskGates: profit locks reduce at +0.5%, flat at +0.8%", () => {
  assert.equal(riskGates({ ...gateBase, equity: 100_500 }).reduceHalf, true);
  const g = riskGates({ ...gateBase, equity: 100_800 });
  assert.equal(g.flatAll, true);
});

test("riskGates: drawdown -0.8% halts for the window", () => {
  const g = riskGates({ ...gateBase, equity: 99_200, dayOpenEquity: 99_200 });
  assert.equal(g.halted, true);
  assert.equal(g.flatAll, true);
});

test("riskGates: round-trip caps and window times", () => {
  assert.equal(riskGates({ ...gateBase, roundTripsToday: 4 }).noNewEntries, true);
  assert.equal(riskGates({ ...gateBase, roundTripsTotal: 16 }).noNewEntries, true);
  const late = riskGates({ ...gateBase, now: Date.parse("2027-01-02T13:00:00Z") });
  assert.equal(late.noNewEntries, true);
  assert.equal(late.flatAll, false);
  const flat = riskGates({ ...gateBase, now: Date.parse("2027-01-02T20:00:00Z") });
  assert.equal(flat.flatAll, true);
});

// ---------- pending orders ----------

test("pendingBlocks blocks inside the window, frees after expiry", () => {
  const pending = { "A_YES.POLYMARKET": { side: "buy", at: NOW } };
  assert.equal(pendingBlocks(pending, "A_YES.POLYMARKET", NOW + 60_000), true);
  assert.equal(pendingBlocks(pending, "A_YES.POLYMARKET", NOW + CONFIG.pendingBlockMs), false);
  assert.equal(pendingBlocks(pending, "B_YES.POLYMARKET", NOW), false);
});

test("reconcilePending: buy fills when held, sell fills when flat", () => {
  const pending = {
    "A_YES.POLYMARKET": { side: "buy", at: NOW },
    "B_YES.POLYMARKET": { side: "sell", at: NOW },
    "C_YES.POLYMARKET": { side: "buy", at: NOW },
  };
  const held = new Map([["A_YES.POLYMARKET", 100]]);
  const { cleared, pending: still } = reconcilePending(pending, held, NOW + 60_000);
  const bySymbol = Object.fromEntries(cleared.map((c) => [c.symbol, c.outcome]));
  assert.equal(bySymbol["A_YES.POLYMARKET"], "filled");
  assert.equal(bySymbol["B_YES.POLYMARKET"], "filled");
  assert.deepEqual(Object.keys(still), ["C_YES.POLYMARKET"]);
});

test("reconcilePending: unfilled buy expires after the block window", () => {
  const pending = { "A_YES.POLYMARKET": { side: "buy", at: NOW } };
  const { cleared, pending: still } = reconcilePending(pending, new Map(), NOW + CONFIG.pendingBlockMs);
  assert.equal(cleared[0].outcome, "expired");
  assert.deepEqual(still, {});
});

// ---------- order shape, tags, bind ----------

test("buildRaceOrder is a prediction market order without position_effect", () => {
  const order = buildRaceOrder({ symbol: "A_YES.POLYMARKET", side: "buy", qty: 3658.53 });
  assert.deepEqual(order, {
    client_order_id: "dry-run",
    symbol: "A_YES.POLYMARKET",
    asset_class: "prediction",
    side: "buy",
    type: "market",
    qty: "3658.53",
    time_in_force: "gtc",
  });
  assert.throws(() => buildRaceOrder({ symbol: "BTC-PERP.HYPERLIQUID", side: "buy", qty: 1 }));
  assert.throws(() => buildRaceOrder({ symbol: "A_YES.POLYMARKET", side: "buy", qty: 0 }));
});

test("clientOrderId tags mf1.<commit8>.<seq> and validates inputs", () => {
  assert.equal(clientOrderId("ae264102", 1), "mf1.ae264102.1");
  assert.equal(clientOrderId("0123abcd", 42), "mf1.0123abcd.42");
  assert.throws(() => clientOrderId("XYZ", 1));
  assert.throws(() => clientOrderId("ae264102", 0));
});

test("bindNonce is deterministic, well-formed, slug-sensitive", () => {
  const a = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  const b = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  const c = bindNonce("predicted-perps-week-01", "acct-1", "agt_1");
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.throws(() => bindNonce("", "acct-1", "agt_1"));
});

test("buildBindOrder defaults to the official starter order", () => {
  const nonce = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  assert.deepEqual(buildBindOrder({}, nonce), {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  });
  assert.throws(() => buildBindOrder({ BIND_LIMIT_PRICE: "5000" }, nonce), /refusing/);
  assert.equal(
    buildBindOrder({ BIND_LIMIT_PRICE: "5000", BIND_ALLOW_HIGH_LIMIT: "1" }, nonce).limit_price,
    "5000"
  );
  assert.throws(() => buildBindOrder({}, "not-a-nonce"));
});

test("liveGuard requires LIVE=1, key, and valid COMMIT8", () => {
  assert.equal(liveGuard({}).live, false);
  assert.equal(liveGuard({ LIVE: "1", CT_API_KEY: "k", COMMIT8: "ae264102" }).live, true);
  assert.equal(liveGuard({ LIVE: "1", PREDICTED_API_KEY: "k", COMMIT8: "ae264102" }).live, true);
  assert.equal(liveGuard({ LIVE: "1", CT_API_KEY: "k", COMMIT8: "nope" }).live, false);
  assert.equal(liveGuard({ CT_API_KEY: "k", COMMIT8: "ae264102" }).live, false);
});

// ---------- symbol mapping ----------

test("contractSymbol builds venue symbols from slugs", () => {
  assert.equal(contractSymbol("will-it-rain", "YES", "111"), "WILL_IT_RAIN_YES.POLYMARKET");
  assert.equal(contractSymbol("Will It Rain?!", "NO", "222"), "WILL_IT_RAIN_NO.POLYMARKET");
  assert.equal(isPredictionSymbol("WILL_IT_RAIN_YES.POLYMARKET"), true);
  assert.equal(isPredictionSymbol("BTC-USD"), false);
  assert.equal(eventKey("WILL_IT_RAIN_YES.POLYMARKET"), "WILL_IT_RAIN");
});

test("contractSymbol truncates long slugs with a hash, fitting 64 chars", () => {
  const slug = "a-very-long-polymarket-question-slug-that-goes-on-and-on-and-on-forever";
  const symbol = contractSymbol(slug, "YES", "999");
  assert.ok(symbol.length <= 64);
  assert.ok(symbol.endsWith("_YES.POLYMARKET"));
  // Deterministic for the same token, different for another token.
  assert.equal(symbol, contractSymbol(slug, "YES", "999"));
  assert.notEqual(symbol, contractSymbol(slug, "YES", "888"));
});

// ---------- gamma parsing ----------

function gammaMarket(overrides = {}) {
  return {
    slug: "will-it-rain",
    question: "Will it rain?",
    active: true,
    closed: false,
    volume24hr: 123_456,
    endDate: "2027-02-01T00:00:00Z",
    outcomes: '["Yes", "No"]',
    outcomePrices: '["0.81", "0.19"]',
    clobTokenIds: '["111", "222"]',
    ...overrides,
  };
}

test("candidatesFromGamma maps both sides with tokens and indicative prices", () => {
  const candidates = candidatesFromGamma([gammaMarket()]);
  assert.equal(candidates.length, 2);
  const yes = candidates.find((c) => c.side === "YES");
  assert.equal(yes.symbol, "WILL_IT_RAIN_YES.POLYMARKET");
  assert.equal(yes.token, "111");
  assert.equal(yes.indicativePrice, 0.81);
  assert.equal(yes.endsAt, FAR_END);
});

test("candidatesFromGamma matches tokens by outcome label, not position", () => {
  const candidates = candidatesFromGamma([
    gammaMarket({
      outcomes: '["No", "Yes"]',
      outcomePrices: '["0.19", "0.81"]',
      clobTokenIds: '["222", "111"]',
    }),
  ]);
  const yes = candidates.find((c) => c.side === "YES");
  assert.equal(yes.token, "111");
  assert.equal(yes.indicativePrice, 0.81);
});

test("candidatesFromGamma skips non-Yes/No outcomes and closed markets", () => {
  assert.equal(
    candidatesFromGamma([gammaMarket({ outcomes: '["Team A", "Team B"]' })]).length,
    0
  );
  assert.equal(candidatesFromGamma([gammaMarket({ closed: true })]).length, 0);
  assert.equal(candidatesFromGamma([gammaMarket({ clobTokenIds: '["111"]' })]).length, 0);
});

test("prefilterCandidates keeps near-band, far-ending, most liquid first", () => {
  const candidates = candidatesFromGamma([
    gammaMarket({ slug: "cheap", indicativePrice: undefined, outcomePrices: '["0.40", "0.60"]' }),
    gammaMarket({ slug: "soon", endDate: "2027-01-05T00:00:00Z" }),
    gammaMarket({ slug: "good", volume24hr: 10 }),
    gammaMarket({ slug: "better", volume24hr: 999_999 }),
  ]);
  const shortlist = prefilterCandidates(candidates, NOW);
  const slugs = shortlist.map((c) => c.slug);
  assert.ok(!slugs.includes("cheap"));
  assert.ok(!slugs.includes("soon"));
  assert.equal(slugs[0], "better");
});

test("attachBooks drops candidates without a book", () => {
  const candidates = candidatesFromGamma([gammaMarket()]);
  const books = new Map([["111", { bid: 0.8, ask: 0.82, mid: 0.81 }]]);
  const priced = attachBooks(candidates, books);
  assert.equal(priced.length, 1);
  assert.equal(priced[0].side, "YES");
  assert.ok(Math.abs(priced[0].spread - 0.02) < 1e-9);
});
