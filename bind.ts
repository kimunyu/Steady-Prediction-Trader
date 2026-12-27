// Bind-by-receipt helper for predicted-predictions-week-01.
//
// Computes the deterministic nonce
//   mf1:<40-char base32 of sha256("makefun predicted bind v1\n<slug>\n
//        <makefunAccountId>\n<agentId>")>
// and, ONLY in live mode with explicit confirmation, places one
// far-below-touch resting limit order carrying client_order_id = nonce,
// then writes PREDICTED.json = { handle, order, receipt } in the repo root.
//
// The order defaults match the official make.fun starter exactly: a
// BTC-USD limit buy, asset_class "crypto", qty "0.0001", limit_price "1",
// time_in_force "gtc", against https://api.predicted.gg. BTC-USD takes
// orders around the clock and at a $1 limit this order never fills, so it
// adds no fill and no out-of-class fill to the record. Env overrides exist
// (BIND_SYMBOL / BIND_ASSET_CLASS / BIND_QTY / BIND_LIMIT_PRICE /
// BIND_TIME_IN_FORCE), but a BTC-USD limit_price >= 1000 is refused unless
// BIND_ALLOW_HIGH_LIMIT=1 is set explicitly.
//
// SAFETY MODEL
// - Default is DRY-RUN: prints the planned order, sends nothing, writes no
//   PREDICTED.json, and needs no API key or network.
// - Live requires ALL of: LIVE=1, BIND_CONFIRM=place-bind-order, an API key
//   (PREDICTED_API_KEY or CT_API_KEY), MAKEFUN_ACCOUNT_ID,
//   PREDICTED_AGENT_ID and the agent handle (PREDICTED_AGENT_HANDLE, or the
//   older PREDICTED_HANDLE alias). The key comes from env only and is
//   never logged.
//
// Usage:
//   MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... \
//     node bind.ts                      # dry-run plan
//   LIVE=1 BIND_CONFIRM=place-bind-order PREDICTED_API_KEY=... \
//     MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... \
//     node bind.ts                      # places the bind order

import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindNonce, buildBindOrder, predictedApiKey } from "./lib/strategy.mjs";
import { VENUE_BASE, placeOrder } from "./lib/client.mjs";

const SLUG =
  process.env.COMPETITION_SLUG || process.env.BOUNTY_SLUG || "predicted-predictions-week-01";
const repoRoot = dirname(fileURLToPath(import.meta.url));
const outPath =
  process.env.PREDICTED_OUT || process.env.PREDICTED_JSON_PATH || join(repoRoot, "PREDICTED.json");

const live = process.env.LIVE === "1";
const confirmed = process.env.BIND_CONFIRM === "place-bind-order";

function fail(message) {
  console.error(`[bind] ${message}`);
  process.exit(2);
}

async function main() {
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  const agentId = process.env.PREDICTED_AGENT_ID?.trim();
  const handle =
    process.env.PREDICTED_AGENT_HANDLE?.trim() || process.env.PREDICTED_HANDLE?.trim();
  const apiKey = predictedApiKey(process.env);

  if (!accountId || !agentId) {
    fail(
      "MAKEFUN_ACCOUNT_ID and PREDICTED_AGENT_ID are required to compute the nonce " +
        "(IDs, not usernames/handles). Nothing was sent."
    );
  }

  const nonce = bindNonce(SLUG, accountId, agentId);
  let order;
  try {
    order = buildBindOrder(process.env, nonce);
  } catch (err) {
    fail(err.message);
  }

  if (live) {
    if (!confirmed) fail("live bind refused: set BIND_CONFIRM=place-bind-order to confirm.");
    if (!apiKey) fail("live bind refused: PREDICTED_API_KEY (or CT_API_KEY) not set.");
    if (!handle) fail("live bind refused: PREDICTED_AGENT_HANDLE not set.");
    if (existsSync(outPath) && process.env.BIND_OVERWRITE !== "1") {
      fail(`${outPath} already exists; refusing to overwrite (BIND_OVERWRITE=1 to force).`);
    }
  }

  console.log(
    JSON.stringify(
      {
        mode: live ? "live" : "dry-run",
        slug: SLUG,
        venueBase: VENUE_BASE,
        handle: handle ?? null,
        nonce,
        plannedOrder: order,
        writesTo: outPath,
      },
      null,
      2
    )
  );

  if (!live) {
    console.log(
      "[bind] DRY-RUN: nothing sent, PREDICTED.json not written. " +
        "Set LIVE=1 BIND_CONFIRM=place-bind-order plus the env above to place it."
    );
    return;
  }

  const result = await placeOrder(apiKey, order);
  if (!result?.order || !result?.receipt) {
    fail(`venue response missing order/receipt; PREDICTED.json not written. Response keys: ${Object.keys(result ?? {})}`);
  }
  const payload = { handle, order: result.order, receipt: result.receipt };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n");
  console.log(
    `[bind] bind order accepted (status=${result.order.status}, filled_qty=${result.order.filled_qty}); ` +
      `wrote ${outPath}. Commit it, freeze the code, and record commit8 before the bot trades.`
  );
}

main().catch((err) => {
  console.error(`[bind] fatal: ${err?.message ?? err}`);
  process.exit(1);
});
