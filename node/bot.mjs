#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  ALLOWED_PERPS,
  RISK,
  helpText,
  parseArgs,
  readApiKey,
  readApiUrl,
  readCommit8,
  readHandle,
  readPollIntervalMs,
  readStatePath,
} from "./config.mjs";
import { createApi } from "./api.mjs";
import {
  catalogBySymbol,
  fallbackCatalog,
  filterPerpUniverse,
  isAllowedPerpInstrument,
} from "./instruments.mjs";
import { loadMarketData } from "./market.mjs";
import { buildStrategyTargets } from "./strategy.mjs";
import { evaluateRisk, enforceTargetGuards, grossExposure } from "./risk.mjs";
import { loadState, saveState } from "./state.mjs";
import {
  allocateClientOrderId,
  assertCommit8,
  firstSafeOrder,
  planRebalanceOrders,
  toVenueOrder,
} from "./orders.mjs";
import {
  cancelThenFlatten,
  filterSendable,
  openOrders,
} from "./pending.mjs";
import { sleep } from "./http.mjs";
import { toNumber } from "./decimal.mjs";

function log(...args) {
  const ts = new Date().toISOString();
  console.log(`[${ts}]`, ...args);
}

function marksFrom(markets, positions) {
  const marks = {};
  for (const symbol of ALLOWED_PERPS) {
    if (markets[symbol]?.mark > 0) marks[symbol] = markets[symbol].mark;
  }
  for (const pos of positions || []) {
    if (!marks[pos.symbol] && toNumber(pos.mark_price) > 0) marks[pos.symbol] = toNumber(pos.mark_price);
  }
  return marks;
}

function currentQtyMap(positions) {
  const map = Object.fromEntries(ALLOWED_PERPS.map((s) => [s, 0]));
  for (const pos of positions || []) {
    if (ALLOWED_PERPS.includes(pos.symbol)) map[pos.symbol] = toNumber(pos.qty);
  }
  return map;
}

async function loadCatalog(api, dryRun) {
  if (!api) return fallbackCatalog();
  try {
    const listed = await api.listInstruments({ assetClass: "crypto" });
    const { accepted, rejected } = filterPerpUniverse(listed);
    const verified = [];
    for (const symbol of ALLOWED_PERPS) {
      let inst = accepted.find((row) => row.symbol === symbol);
      if (!inst) {
        try {
          const one = await api.getInstrument(symbol);
          if (isAllowedPerpInstrument(one)) inst = one;
        } catch {
          inst = null;
        }
      }
      if (inst) verified.push(inst);
    }
    if (verified.length !== ALLOWED_PERPS.length) {
      const missing = ALLOWED_PERPS.filter((s) => !verified.some((v) => v.symbol === s));
      throw new Error(`Verified perp catalog incomplete; missing ${missing.join(", ")}`);
    }
    const spotRejected = rejected.filter((r) => String(r.symbol || "").endsWith("-USD"));
    if (spotRejected.length) {
      log(`rejected ${spotRejected.length} spot instruments from crypto list`);
    }
    return verified;
  } catch (err) {
    if (dryRun) {
      log(`instrument fetch failed in dry-run, using fallback catalog: ${err.message}`);
      return fallbackCatalog();
    }
    throw err;
  }
}

async function loadAccountState(api, dryRun) {
  if (!api) {
    return {
      account: {
        equity: "100000",
        cash: "100000",
        maintenance_requirement: "0",
        buying_power: "100000",
      },
      positions: [],
      orders: [],
    };
  }
  const [account, positions, orders] = await Promise.all([
    api.getAccount(),
    api.listPositions(),
    api.listOrders({ status: "open" }),
  ]);
  return { account, positions, orders };
}

function flattenIntents(positions, markets, catalog, equity) {
  const intents = [];
  for (const pos of positions || []) {
    const symbol = pos.symbol;
    if (!ALLOWED_PERPS.includes(symbol)) continue;
    const qty = toNumber(pos.qty);
    if (!qty) continue;
    const inst = catalog.get(symbol);
    const price = markets[symbol]?.mark || toNumber(pos.mark_price) || toNumber(pos.avg_cost);
    const planned = planRebalanceOrders({
      symbol,
      currentQty: qty,
      targetNotional: 0,
      price,
      equity: Math.max(toNumber(equity), 1),
      instrument: inst,
    });
    intents.push(...planned.filter((o) => o.reduceOnly));
  }
  return intents;
}

async function submitIntent({ api, intent, state, commit8, catalog, dryRun }) {
  const clientOrderId = allocateClientOrderId(state, commit8);
  const body = toVenueOrder(intent, { clientOrderId, catalog });
  if (dryRun || !api) {
    log("dry-run order", JSON.stringify(body));
    return { dryRun: true, order: body };
  }
  const placed = await api.placeOrder(body);
  log(
    "placed",
    placed?.order?.id || "",
    body.symbol,
    body.side,
    body.qty,
    body.client_order_id,
    body.position_effect,
  );
  return placed;
}

export async function runCycle({
  api,
  state,
  commit8,
  dryRun = false,
  now = new Date(),
  fetchImpl,
} = {}) {
  assertCommit8(commit8);
  const catalogList = await loadCatalog(api, dryRun);
  const catalog = catalogBySymbol(catalogList);
  for (const inst of catalogList) {
    if (!isAllowedPerpInstrument(inst)) {
      throw new Error(`Catalog contains non-perp instrument ${inst.symbol}`);
    }
  }

  const { account, positions, orders } = await loadAccountState(api, dryRun);
  const markets = await loadMarketData({ api, state, fetchImpl, now: now.getTime() });
  const marks = marksFrom(markets, positions);
  const equity = toNumber(account.equity);
  const risk = evaluateRisk({ state, account, positions, marks, now });

  log(
    `equity=${equity.toFixed(2)} gross=${grossExposure(positions, marks).toFixed(2)} ` +
      `day=${state.utcDay} lock=${state.dayLockState} action=${risk.action} cap=${risk.grossCap}`,
  );

  const placed = [];

  if (risk.flatten) {
    const result = await cancelThenFlatten({
      orders,
      cancelOrder: dryRun || !api ? async (id) => ({ id, dryRun: true }) : (id) => api.cancelOrder(id),
      refreshOrders: dryRun || !api ? async () => [] : () => api.listOrders({ status: "open" }),
      flatten: async () => {
        const livePositions = dryRun || !api ? positions : await api.listPositions();
        const intents = flattenIntents(livePositions, markets, catalog, equity);
        const { send } = filterSendable(intents, dryRun || !api ? [] : await api.listOrders({ status: "open" }));
        const out = [];
        for (const intent of send) {
          if (!intent.reduceOnly) continue;
          out.push(await submitIntent({ api, intent, state, commit8, catalog, dryRun }));
        }
        return { orders: out };
      },
      log,
    });
    state.lastCycleAt = now.toISOString();
    return { risk, markets, placed: result.flattenResult?.orders ?? [], flatten: result };
  }

  const strategy = buildStrategyTargets({
    markets,
    positions,
    equity,
    grossCap: risk.grossCap,
  });
  let targets = enforceTargetGuards(strategy.targets, {
    equity,
    grossCap: risk.grossCap,
    haltNewEntries: false,
  });
  if (risk.haltNewEntries) {
    targets = Object.fromEntries(ALLOWED_PERPS.map((s) => [s, 0]));
  }

  const qtyMap = currentQtyMap(positions);
  const planned = [];
  for (const symbol of ALLOWED_PERPS) {
    const inst = catalog.get(symbol);
    const price = markets[symbol]?.mark;
    if (!(price > 0) || !inst) continue;
    const ordersForSymbol = planRebalanceOrders({
      symbol,
      currentQty: qtyMap[symbol],
      targetNotional: targets[symbol] || 0,
      price,
      equity,
      instrument: inst,
    });
    const first = firstSafeOrder(ordersForSymbol);
    if (first) planned.push(first);
  }

  const liveOpen = openOrders(orders);
  const { send, skipped } = filterSendable(planned, liveOpen);
  if (skipped.length) {
    log(`pending guard skipped ${skipped.map((s) => s.symbol).join(", ")}`);
  }

  for (const intent of send) {
    if (intent.reduceOnly !== true && risk.haltNewEntries) continue;
    if (!intent.reduceOnly) {
      const notional = Math.abs(intent.qty * (markets[intent.symbol]?.mark || 0));
      if (notional > equity * RISK.venueOpenOrderFrac) {
        log(`refusing oversized open ${intent.symbol} notional=${notional.toFixed(2)}`);
        continue;
      }
    }
    placed.push(await submitIntent({ api, intent, state, commit8, catalog, dryRun }));
  }

  state.lastTargets = targets;
  state.lastCycleAt = now.toISOString();
  return { risk, strategy, targets, placed, skipped };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    console.error(helpText());
    process.exitCode = 1;
    return;
  }
  if (flags.help) {
    process.stdout.write(helpText());
    return;
  }

  const apiUrl = readApiUrl(env);
  const apiKey = readApiKey(env);
  const handle = readHandle(env);
  const commit8 = readCommit8(env);
  const pollMs = readPollIntervalMs(env);
  const statePath = readStatePath(env);

  if (!flags.dryRun && !apiKey) {
    console.error("CT_API_KEY is required unless --dry-run is set");
    process.exitCode = 1;
    return;
  }
  try {
    assertCommit8(commit8);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  log(`Solstice Perps handle=${handle} api=${apiUrl} dryRun=${flags.dryRun} once=${flags.once}`);

  const api = apiKey ? createApi({ baseUrl: apiUrl, apiKey }) : null;
  const state = loadState(statePath);

  const loopOnce = async () => {
    const result = await runCycle({
      api,
      state,
      commit8,
      dryRun: flags.dryRun || !apiKey,
    });
    saveState(statePath, state);
    return result;
  };

  if (flags.once) {
    await loopOnce();
    return;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    try {
      await loopOnce();
    } catch (err) {
      log("cycle error:", err.message);
    }
    if (stopping) break;
    await sleep(pollMs);
  }
  saveState(statePath, state);
  log("stopped");
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
