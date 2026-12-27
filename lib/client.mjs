// HTTP helpers for predicted.gg (venue) and Polymarket (public prices).
// No external dependencies: Node 22+ global fetch only.
// The API key is read by callers from the environment and passed in here;
// it is never logged by this module. Polymarket's public API needs no key.
//
// predicted.gg serves no market quotes, so prices come from Polymarket:
// gamma-api lists markets (slug, tokens, volume, end date, indicative
// outcome prices) and the CLOB books endpoint gives best bid/ask per token.
// A contract is matched to a Polymarket market by rebuilding predicted.gg's
// symbol from the market slug (see contractSymbol in lib/strategy.mjs, the
// same construction the official starter uses). If a symbol cannot be
// matched, or its book is missing/one-sided, the caller skips that contract:
// prices are never guessed.

import { CONFIG, contractSymbol, isPredictionSymbol } from "./strategy.mjs";

// Venue base URL, matching the official starter: api.predicted.gg by
// default, overridable via PREDICTED_API_URL / CT_API_URL.
export const VENUE_BASE = (
  process.env.PREDICTED_API_URL ||
  process.env.CT_API_URL ||
  process.env.PREDICTED_API_BASE ||
  "https://api.predicted.gg"
).replace(/\/+$/, "");
export const GAMMA_BASE = "https://gamma-api.polymarket.com";
export const CLOB_BASE = "https://clob.polymarket.com";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, options = {}, { retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text.slice(0, 500) };
    }
    if (res.ok) return body;
    // Honour Retry-After on 429/503.
    if ((res.status === 429 || res.status === 503) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000;
      await sleep(Math.min(waitMs, 60_000));
      continue;
    }
    const message = body?.message || body?.error || res.statusText;
    lastError = new Error(`HTTP ${res.status} ${url}: ${message}`);
    lastError.status = res.status;
    lastError.body = body;
    throw lastError;
  }
  throw lastError;
}

function venueHeaders(apiKey) {
  return {
    "content-type": "application/json",
    accept: "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

export async function venueGet(path, apiKey) {
  return fetchJson(`${VENUE_BASE}${path}`, { headers: venueHeaders(apiKey) });
}

export async function venuePost(path, apiKey, payload) {
  return fetchJson(`${VENUE_BASE}${path}`, {
    method: "POST",
    headers: venueHeaders(apiKey),
    body: JSON.stringify(payload),
  });
}

/**
 * All open prediction instruments the venue confirms as tradable, as a
 * Map symbol -> instrument (min_qty, qty_increment, ...). Paginated with
 * the venue cursor. Only symbols in this map may ever be ordered live.
 */
export async function fetchPredictionInstruments(apiKey) {
  const confirmed = new Map();
  let cursor = "";
  do {
    const page = await venueGet(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
      }`,
      apiKey
    );
    const items = page?.items ?? page?.instruments ?? (Array.isArray(page) ? page : []);
    for (const inst of items) {
      if (!inst?.symbol || !isPredictionSymbol(inst.symbol)) continue;
      if (inst.tradable === false || inst.close_only) continue;
      confirmed.set(inst.symbol, inst);
    }
    cursor = page?.has_more ? page.next_cursor : "";
  } while (cursor);
  return confirmed;
}

export async function fetchAccount(apiKey) {
  return venueGet("/v1/account", apiKey);
}

export async function fetchPositions(apiKey) {
  const page = await venueGet("/v1/positions", apiKey);
  return page?.items ?? (Array.isArray(page) ? page : []);
}

export async function placeOrder(apiKey, order) {
  // OrderRequest per predicted.gg OpenAPI: decimal strings for qty/prices,
  // client_order_id is the idempotency key (safe to retry with the same id,
  // but this bot never reuses an id: seq is persistent and monotonic).
  return venuePost("/v1/orders", apiKey, order);
}

// ---------- Polymarket public data (no key) ----------

// Gamma sends some list fields as arrays and some as a JSON string.
function gammaList(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Turn raw gamma markets into contract candidates, one per side.
 * Only binary Yes/No markets are accepted, and the token for each side is
 * matched by its outcome label (never assumed from position alone), so a
 * market listing ["No", "Yes"] still maps correctly. Markets with other
 * outcome labels (team names etc.) are skipped: we cannot prove which token
 * predicted.gg calls _YES for them, and a wrong mapping means a wrong price.
 * candidate: { symbol, token, slug, side, question, volume24hr, endsAt,
 *              indicativePrice }
 */
export function candidatesFromGamma(markets) {
  const out = [];
  for (const m of markets ?? []) {
    if (!m?.slug || m.closed || m.active === false) continue;
    const tokens = gammaList(m.version === "v2" ? m.positionIds : m.clobTokenIds);
    const outcomes = gammaList(m.outcomes).map((o) => String(o).trim().toLowerCase());
    const prices = gammaList(m.outcomePrices).map(Number);
    if (tokens.length !== 2 || outcomes.length !== 2) continue;
    const yesIdx = outcomes.indexOf("yes");
    const noIdx = outcomes.indexOf("no");
    if (yesIdx < 0 || noIdx < 0) continue;
    const endsAt = Date.parse(m.endDate);
    for (const [side, idx] of [
      ["YES", yesIdx],
      ["NO", noIdx],
    ]) {
      const token = String(tokens[idx]);
      out.push({
        symbol: contractSymbol(m.slug, side, token),
        token,
        slug: m.slug,
        side,
        question: m.question ?? null,
        volume24hr: Number(m.volume24hr) || 0,
        endsAt: Number.isFinite(endsAt) ? endsAt : null,
        indicativePrice: Number.isFinite(prices[idx]) ? prices[idx] : null,
      });
    }
  }
  return out;
}

/**
 * The most-traded active Polymarket markets, `pages` x 100 at a time.
 * The starter searches the top 500 by 24h volume; so do we.
 */
export async function fetchGammaMarkets(pages = 5) {
  const markets = [];
  for (let offset = 0; offset < pages * 100; offset += 100) {
    const page = await fetchJson(
      `${GAMMA_BASE}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
      { headers: { accept: "application/json" } }
    );
    if (!Array.isArray(page) || page.length === 0) break;
    markets.push(...page);
    if (page.length < 100) break;
  }
  return markets;
}

/**
 * Best bid/ask/mid per token from the CLOB books endpoint, one call.
 * Tokens with a missing or empty side are left out of the map entirely:
 * no book, no price, no trade.
 * Returns Map token -> { bid, ask, mid }.
 */
export async function fetchBooks(tokens) {
  const books = new Map();
  const unique = [...new Set((tokens ?? []).filter(Boolean).map(String))];
  if (unique.length === 0) return books;
  const docs = await fetchJson(`${CLOB_BASE}/books`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(unique.map((t) => ({ token_id: t }))),
  });
  for (const doc of Array.isArray(docs) ? docs : []) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter((p) => p > 0);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter((p) => p > 0);
    if (bids.length === 0 || asks.length === 0) continue;
    const bid = Math.max(...bids);
    const ask = Math.min(...asks);
    if (ask < bid) continue;
    books.set(String(doc.asset_id), { bid, ask, mid: (bid + ask) / 2 });
  }
  return books;
}

/** Attach book prices to candidates; candidates without a book are dropped. */
export function attachBooks(candidates, books) {
  const out = [];
  for (const c of candidates ?? []) {
    const book = books.get(String(c.token));
    if (!book) continue;
    out.push({ ...c, bid: book.bid, ask: book.ask, mid: book.mid, spread: book.ask - book.bid });
  }
  return out;
}

/**
 * Cheap pre-filter before spending a books call: end date far enough out and
 * gamma's indicative price near the favourite band (widened a little, since
 * the book mid is the real test in selectUniverse). Sorted by volume.
 */
export function prefilterCandidates(candidates, now = Date.now(), limit = 80) {
  const earliestEnd = Math.max(
    now + CONFIG.minDaysToEnd * 86_400_000,
    Date.parse(CONFIG.noEndBefore)
  );
  return (candidates ?? [])
    .filter(
      (c) =>
        c.endsAt >= earliestEnd &&
        c.indicativePrice != null &&
        c.indicativePrice >= CONFIG.minPrice - 0.05 &&
        c.indicativePrice <= CONFIG.maxPrice + 0.02
    )
    .sort((a, b) => (b.volume24hr ?? 0) - (a.volume24hr ?? 0))
    .slice(0, limit);
}

/**
 * Find specific venue symbols among Polymarket's most-traded markets.
 * Returns Map symbol -> candidate (with token). Symbols not found in the
 * top markets are simply absent; the caller skips them.
 */
export async function findContractsBySymbol(symbols, pages = 5) {
  const wanted = new Set(symbols ?? []);
  const found = new Map();
  if (wanted.size === 0) return found;
  const markets = await fetchGammaMarkets(pages);
  for (const c of candidatesFromGamma(markets)) {
    if (wanted.has(c.symbol)) found.set(c.symbol, c);
  }
  return found;
}
