/** Runtime configuration. Secrets are read from the environment only. */

export const DEFAULT_API_URL = "https://api.predicted.gg";
export const DEFAULT_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_STATE_PATH = ".solstice-state.json";
export const DEFAULT_HANDLE = "solstice-perps";

export const ALLOWED_PERPS = Object.freeze([
  "BTC-PERP.HYPERLIQUID",
  "ETH-PERP.HYPERLIQUID",
  "SOL-PERP.HYPERLIQUID",
  "XRP-PERP.HYPERLIQUID",
  "HYPE-PERP.HYPERLIQUID",
  "NEAR-PERP.HYPERLIQUID",
  "ZEC-PERP.HYPERLIQUID",
]);

export const BASE_TO_SYMBOL = Object.freeze({
  BTC: "BTC-PERP.HYPERLIQUID",
  ETH: "ETH-PERP.HYPERLIQUID",
  SOL: "SOL-PERP.HYPERLIQUID",
  XRP: "XRP-PERP.HYPERLIQUID",
  HYPE: "HYPE-PERP.HYPERLIQUID",
  NEAR: "NEAR-PERP.HYPERLIQUID",
  ZEC: "ZEC-PERP.HYPERLIQUID",
});

export const SYMBOL_TO_BASE = Object.freeze(
  Object.fromEntries(Object.entries(BASE_TO_SYMBOL).map(([base, symbol]) => [symbol, base])),
);

/** Fallback Hyperliquid size decimals used only when /v1/instruments is unavailable in dry-run. */
export const FALLBACK_QTY_INCREMENT = Object.freeze({
  "BTC-PERP.HYPERLIQUID": "0.00001",
  "ETH-PERP.HYPERLIQUID": "0.0001",
  "SOL-PERP.HYPERLIQUID": "0.01",
  "XRP-PERP.HYPERLIQUID": "1",
  "HYPE-PERP.HYPERLIQUID": "0.01",
  "NEAR-PERP.HYPERLIQUID": "0.1",
  "ZEC-PERP.HYPERLIQUID": "0.01",
});

export const FALLBACK_PRICE_INCREMENT = Object.freeze({
  "BTC-PERP.HYPERLIQUID": "1",
  "ETH-PERP.HYPERLIQUID": "0.1",
  "SOL-PERP.HYPERLIQUID": "0.001",
  "XRP-PERP.HYPERLIQUID": "0.00001",
  "HYPE-PERP.HYPERLIQUID": "0.001",
  "NEAR-PERP.HYPERLIQUID": "0.0001",
  "ZEC-PERP.HYPERLIQUID": "0.01",
});

export const RISK = Object.freeze({
  bountyLeverageCap: 5.0,
  targetGross: 2.5,
  highConvictionGross: 3.0,
  maxTargetGross: 3.0,
  hardGrossCap: 4.0,
  maxOrderFrac: 0.20,
  venueOpenOrderFrac: 0.25,
  maxNameFrac: 2.0,
  minTradeNotional: 1000,
  turnoverDeadbandFrac: 0.35,
  targetDailyVol: 0.045,
  dailyLossStop: -0.015,
  peakDrawdownStop: 0.045,
  nextDayGrossAfterDd: 2.0,
  marginFlattenRatio: 1.50,
  marginDeleverRatio: 2.00,
  marginDeleverGross: 2.2,
  profitLockArm: 0.012,
  profitLockTrimGiveback: 0.35,
  profitLockTrimGross: 1.2,
  profitLockFlattenGiveback: 0.55,
  profitLockFlattenFloor: 0.0035,
  bigDayGain: 0.06,
  bigDayGross: 1.0,
  bigDayFlattenGiveback: 0.20,
  exhaustionMove: 0.09,
  crowdedFunding: 0.00005,
  topNamesMin: 1,
  topNamesMax: 2,
  minConviction: 0.55,
  entryConviction: 0.55,
  holdConviction: 0.20,
  reverseConviction: 0.55,
  rebalanceIntervalMs: 60 * 60 * 1000,
  minHoldMs: 2 * 60 * 60 * 1000,
  limitFallbackMs: 5 * 60 * 1000,
  reconcileGapMs: 10 * 60 * 1000,
  protectiveStopLossFrac: 0.015,
  stopUpdateFrac: 0.003,
  stopSizeChangeFrac: 0.05,
  feeBudgetFrac: 0.002,
  dailyTurnoverCap: 4.0,
  maxEntryReposts: 3,
  maxExitReposts: 2,
});

export function readApiUrl(env = process.env) {
  const raw = env.PREDICTED_API_URL || env.CT_API_URL || DEFAULT_API_URL;
  return String(raw).replace(/\/+$/, "");
}

export function readPollIntervalMs(env = process.env) {
  const n = Number(env.POLL_INTERVAL_MS ?? DEFAULT_POLL_INTERVAL_MS);
  if (!Number.isFinite(n) || n < 1_000) return DEFAULT_POLL_INTERVAL_MS;
  return Math.floor(n);
}

export function readStatePath(env = process.env) {
  return env.SOLSTICE_STATE_PATH || DEFAULT_STATE_PATH;
}

export function readHandle(env = process.env) {
  return env.CT_AGENT_HANDLE || DEFAULT_HANDLE;
}

export function readApiKey(env = process.env) {
  return env.CT_API_KEY || "";
}

export function readCommit8(env = process.env) {
  return env.RACE_COMMIT8 || "";
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags = {
    help: false,
    dryRun: false,
    once: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--once") flags.once = true;
    else {
      const err = new Error(`Unknown argument: ${arg}`);
      err.code = "UNKNOWN_ARG";
      throw err;
    }
  }
  return flags;
}

export function helpText() {
  return `Solstice Perps — predicted.gg crypto perpetuals bot

Usage:
  node node/bot.mjs [--dry-run] [--once] [--help]
  ./scripts/run.sh [--dry-run] [--once] [--help]

Environment:
  CT_API_KEY            predicted.gg agent API key (required unless --dry-run)
  CT_AGENT_HANDLE       agent handle (default: solstice-perps)
  RACE_COMMIT8          first 8 lowercase hex chars of the submitted commit SHA
  PREDICTED_API_URL     API base URL (falls back to CT_API_URL)
  CT_API_URL            API base URL (default: https://api.predicted.gg)
  POLL_INTERVAL_MS      loop interval in milliseconds (default: 60000)
  SOLSTICE_STATE_PATH   persisted state file (default: .solstice-state.json)

Flags:
  --dry-run   compute signals and orders without submitting
  --once      run a single cycle and exit
  --help      show this message
`;
}
