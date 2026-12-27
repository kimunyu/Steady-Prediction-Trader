// Grader entrypoint for make.fun bounty "predicted-predictions-week-01".
//
// Plain JavaScript in a .ts file (no type annotations, no dependencies) so
// Node 22.18+/24 type-stripping runs it without a build step.
//
// The grader sandbox has no network and no secrets, the repo is read-only,
// and output goes to /output. This entrypoint therefore only:
//   1. copies PREDICTED.json (the bind-by-receipt file) to
//      /output/PREDICTED.json when it exists in the repo root, and
//   2. prints a strategy summary, then exits 0.
//
// If PREDICTED.json is absent we warn loudly but still exit 0: the bind gate
// is checked by make.fun against the submitted repo, and crashing here would
// only add a program-harness failure on top of a missing bind. The submitted
// commit must contain a real PREDICTED.json produced by bind.ts — never a
// placeholder.
//
// Local fallback: if /output cannot be created/written (typical on a dev
// machine), output goes to ./output instead. In the grader /output is used.

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(fileURLToPath(import.meta.url));
const predictedPath = join(repoRoot, "PREDICTED.json");

function outputDir() {
  const preferred = process.env.OUTPUT_DIR || "/output";
  try {
    mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = join(process.cwd(), "output");
    mkdirSync(fallback, { recursive: true });
    console.log(`[main] ${preferred} not writable, using fallback ${fallback}`);
    return fallback;
  }
}

console.log("Steady Prediction Trader — predicted-predictions-week-01 entry");
console.log("Bounty: https://make.fun/bounty/predicted-predictions-week-01");
console.log("");
console.log("Strategy summary (conservative, MPPM gamma=10):");
console.log("- Universe: 10-12 most liquid Polymarket prediction contracts on");
console.log("  predicted.gg, favourite side only (price 0.70-0.95, spread <= 0.03,");
console.log("  ending on/after 2027-01-10 so nothing resolves mid-window).");
console.log("- Prices: Polymarket public API (gamma markets + CLOB books); the");
console.log("  venue serves no quotes. Unmapped/unpriced contracts are skipped.");
console.log("- Sizing: 3% of equity per contract, +2% second tranche after +0.02");
console.log("  in our favour; caps 5%/contract, 36% gross, paid in full, no leverage.");
console.log("- Risk: stop at -0.07 from entry or below 0.60; take profit at 0.98");
console.log("  or +0.10; -0.35% daily loss flat, +0.5%/+0.8% daily profit locks,");
console.log("  -0.8% drawdown halt, max 4 round trips/day.");
console.log("- Window: no new entries after 2027-01-02T12:00Z, flat by");
console.log("  2027-01-02T20:00Z, deadline 2027-01-02T23:47Z.");
console.log("- Live bot: bot.ts (dry-run by default; LIVE=1 + env key to trade).");
console.log("  Bind helper: bind.ts writes PREDICTED.json.");
console.log("");

if (existsSync(predictedPath)) {
  const dir = outputDir();
  const dest = join(dir, "PREDICTED.json");
  copyFileSync(predictedPath, dest);
  // The grader reads /output as another user: keep dir and file world-readable.
  try { chmodSync(dir, 0o755); } catch {}
  try { chmodSync(dest, 0o644); } catch {}
  console.log(`[main] copied PREDICTED.json -> ${dest}`);
} else {
  console.log(
    "[main] WARNING: PREDICTED.json not found in repo root. " +
      "Run bind.ts (live, with explicit confirmation) to create the real " +
      "bind-by-receipt file before submitting; a placeholder must never be committed."
  );
}

process.exit(0);
