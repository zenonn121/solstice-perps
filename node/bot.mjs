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
import { loadMarketData, refreshBooks } from "./market.mjs";
import { buildStrategyTargets, shouldRebalance } from "./strategy.mjs";
import { evaluateRisk, enforceTargetGuards, grossExposure } from "./risk.mjs";
import { loadState, saveState } from "./state.mjs";
import {
  allocateClientOrderId,
  assertCommit8,
  decorateEntryIntent,
  planRebalanceOrders,
  sameTickOrders,
  toVenueOrder,
} from "./orders.mjs";
import {
  applyFilledOpen,
  dropWorkingOpen,
  evaluateFeeGuards,
  trackWorkingOpen,
  wouldExceedTurnover,
} from "./fees.mjs";
import {
  canReplaceAfterCancel,
  chunkRepostQty,
  isWorkingLimit,
  nextRepostAction,
  remainingOrderQty,
  shouldCancelInsteadOfRepost,
  workingLimitAgeMs,
} from "./execution.mjs";
import {
  cancelThenFlatten,
  filterSendable,
  isProtectiveStop,
  openStrategyOrders,
} from "./pending.mjs";
import {
  buildProtectiveStopIntent,
  findProtectiveStop,
  stopNeedsUpdate,
} from "./stops.mjs";
import { HttpError, sleep } from "./http.mjs";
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

export function tickGapMs(state, now = new Date()) {
  if (!state?.lastCycleAt) return 0;
  const last = Date.parse(state.lastCycleAt);
  if (!Number.isFinite(last)) return 0;
  return now.getTime() - last;
}

export function needsReconcile(state, now = new Date()) {
  return tickGapMs(state, now) > RISK.reconcileGapMs;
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
        fees_total: "0",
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
    intents.push(...planned.filter((o) => o.reduceOnly).map((o) => ({ ...o, urgent: true, type: "market" })));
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
    body.type,
    body.client_order_id,
    body.position_effect,
  );
  return placed;
}

async function cancelSymbolStop({ api, orders, symbol, dryRun, logFn = log }) {
  const stop = findProtectiveStop(orders, symbol);
  if (!stop) return null;
  logFn(`cancel protective stop ${stop.id} ${symbol}`);
  if (dryRun || !api) return { id: stop.id, dryRun: true };
  try {
    return await api.cancelOrder(stop.id);
  } catch (err) {
    logFn(`stop cancel failed ${symbol}: ${err.message}`);
    return null;
  }
}

async function syncProtectiveStops({
  api,
  state,
  positions,
  orders,
  markets,
  catalog,
  equity,
  commit8,
  dryRun,
}) {
  if (state.stopsUnsupported) return [];
  const placed = [];
  const gross = grossExposure(positions, marksFrom(markets, positions));
  const liveOrders = orders || [];
  if (!state.protectiveStops) state.protectiveStops = {};

  for (const symbol of ALLOWED_PERPS) {
    const pos = (positions || []).find((p) => p.symbol === symbol);
    const qty = toNumber(pos?.qty);
    const existing = findProtectiveStop(liveOrders, symbol);
    if (!qty) {
      if (existing) await cancelSymbolStop({ api, orders: liveOrders, symbol, dryRun });
      delete state.protectiveStops[symbol];
      continue;
    }
    const inst = catalog.get(symbol);
    const mark = markets[symbol]?.mark || toNumber(pos.mark_price);
    const intent = buildProtectiveStopIntent({ symbol, qty, mark, equity, gross, instrument: inst });
    if (!intent) continue;
    const tracked = state.protectiveStops[symbol] || (existing
      ? { qty: existing.qty, stopPrice: existing.stop_price, id: existing.id }
      : null);
    if (existing && !stopNeedsUpdate({ existing: tracked, qty, stopPrice: intent.stopPrice })) {
      continue;
    }
    if (existing) await cancelSymbolStop({ api, orders: liveOrders, symbol, dryRun });
    try {
      const result = await submitIntent({ api, intent, state, commit8, catalog, dryRun });
      placed.push(result);
      state.protectiveStops[symbol] = {
        id: result?.order?.id || null,
        qty: String(Math.abs(qty)),
        stopPrice: intent.stopPrice,
      };
    } catch (err) {
      const rejected =
        err instanceof HttpError && (err.status === 400 || err.status === 422);
      if (rejected) {
        state.stopsUnsupported = true;
        if (!state.stopsRejectLogged) {
          log(`venue rejected protective stop orders; continuing without them: ${err.message}`);
          state.stopsRejectLogged = true;
        }
        return placed;
      }
      throw err;
    }
  }
  return placed;
}

async function lookupOrder(api, order) {
  if (!api || !order) return order;
  try {
    const found = await api.listOrders({
      status: "all",
      clientOrderId: order.client_order_id,
      symbol: order.symbol,
    });
    return found[0] || order;
  } catch {
    return order;
  }
}

async function reconcileWorkingOpens({ api, state, orders, dryRun }) {
  if (!state.workingOpens) state.workingOpens = {};
  const openByKey = new Map();
  for (const order of orders || []) {
    if (order.client_order_id) openByKey.set(order.client_order_id, order);
    if (order.id) openByKey.set(order.id, order);
  }
  for (const [key, row] of Object.entries(state.workingOpens)) {
    const live = openByKey.get(key) || openByKey.get(row.id) || openByKey.get(row.clientOrderId);
    if (live) {
      applyFilledOpen(state, key, live.filled_qty, live.avg_fill_price || live.limit_price || row.price);
      continue;
    }
    if (dryRun || !api) {
      dropWorkingOpen(state, key);
      continue;
    }
    const closed = await lookupOrder(api, { client_order_id: row.clientOrderId, symbol: row.symbol });
    if (closed && toNumber(closed.filled_qty) > 0) {
      applyFilledOpen(state, key, closed.filled_qty, closed.avg_fill_price || row.price);
    }
    dropWorkingOpen(state, key);
  }
}

async function cancelOrderSafe({ api, order, dryRun }) {
  if (!order?.id) return false;
  log(`cancel ${order.id} ${order.symbol} ${order.client_order_id || ""}`.trim());
  if (dryRun || !api) return true;
  try {
    await api.cancelOrder(order.id);
    return true;
  } catch (err) {
    log(`cancel failed ${order.id}: ${err.message}`);
    return false;
  }
}

async function cancelWorkingEntries({ api, state, orders, dryRun }) {
  const cancelled = [];
  for (const order of orders || []) {
    if (!isWorkingLimit(order)) continue;
    if (order.position_effect === "close") continue;
    await cancelOrderSafe({ api, order, dryRun });
    cancelled.push(order);
    dropWorkingOpen(state, order.client_order_id || order.id);
  }
  if (state.workingLimits) {
    for (const [symbol, work] of Object.entries(state.workingLimits)) {
      if (work.kind === "entry") delete state.workingLimits[symbol];
    }
  }
  return cancelled;
}

async function cancelPassiveExits({ api, state, orders, dryRun }) {
  for (const order of orders || []) {
    if (!isWorkingLimit(order)) continue;
    if (order.position_effect !== "close") continue;
    await cancelOrderSafe({ api, order, dryRun });
  }
  if (state.workingLimits) {
    for (const [symbol, work] of Object.entries(state.workingLimits)) {
      if (work.kind === "exit") delete state.workingLimits[symbol];
    }
  }
}

async function manageWorkingLimits({
  api,
  state,
  orders,
  positions,
  markets,
  catalog,
  commit8,
  dryRun,
  now,
  equity,
  targets,
  feeGuard,
  haltNewEntries,
  riskAction,
  fetchImpl,
}) {
  const placed = [];
  if (!state.workingLimits) state.workingLimits = {};
  const qtyMap = currentQtyMap(positions);

  for (const [symbol, work] of Object.entries({ ...state.workingLimits })) {
    const open = (orders || []).filter((o) => o.symbol === symbol && isWorkingLimit(o));
    if (!open.length) {
      delete state.workingLimits[symbol];
      continue;
    }
    const ageMs = workingLimitAgeMs(work, now);
    const action = nextRepostAction({ kind: work.kind, reposts: work.reposts || 0, ageMs });
    if (action === "wait") continue;

    const cancelInstead = shouldCancelInsteadOfRepost({
      kind: work.kind,
      feeGuard,
      haltNewEntries,
      riskAction,
    });

    let cancelledAll = true;
    for (const order of open) {
      const ok = await cancelOrderSafe({ api, order, dryRun });
      if (!ok) cancelledAll = false;
      else dropWorkingOpen(state, order.client_order_id || order.id);
    }
    if (!canReplaceAfterCancel(open.map(() => cancelledAll)) || !cancelledAll) {
      log(`skip replacement ${symbol}: previous cancel failed`);
      continue;
    }

    if (cancelInstead || action === "cancel") {
      delete state.workingLimits[symbol];
      continue;
    }

    const remainingQty = open.reduce((s, o) => s + remainingOrderQty(o), 0);
    const inst = catalog.get(symbol);
    const market = markets[symbol] || {};
    const price = market.mark || toNumber(open[0].limit_price);
    const reduceOnly = work.kind === "exit";
    const chunks = chunkRepostQty({
      symbol,
      side: open[0].side,
      remainingQty,
      currentQty: qtyMap[symbol],
      targetNotional: targets?.[symbol] ?? work.targetNotional ?? 0,
      price,
      equity,
      instrument: inst,
      reduceOnly,
    });

    if (!chunks.length) {
      delete state.workingLimits[symbol];
      continue;
    }

    if (action === "market") {
      for (const chunk of chunks) {
        placed.push(
          await submitIntent({
            api,
            intent: { ...chunk, type: "market", urgent: true, reduceOnly: true },
            state,
            commit8,
            catalog,
            dryRun,
          }),
        );
      }
      delete state.workingLimits[symbol];
      continue;
    }

    const freshMarkets = await refreshBooks(markets, { fetchImpl });
    Object.assign(markets, freshMarkets);
    const fresh = markets[symbol] || market;
    for (const chunk of chunks) {
      const intent = decorateEntryIntent(chunk, fresh, inst);
      if (intent.skip || !(intent.limitPrice > 0)) {
        log(`defer repost ${symbol}: ${intent.skipReason || "no passive price"}`);
        continue;
      }
      const result = await submitIntent({ api, intent, state, commit8, catalog, dryRun });
      placed.push(result);
      if (!reduceOnly) {
        trackWorkingOpen(state, {
          clientOrderId: result?.order?.client_order_id || intent.client_order_id,
          id: result?.order?.id,
          symbol,
          qty: chunk.qty,
          price: intent.limitPrice || price,
        });
      }
    }
    state.workingLimits[symbol] = {
      ...work,
      placedAt: now.toISOString(),
      reposts: (work.reposts || 0) + 1,
    };
  }
  return placed;
}

function rememberOpen(state, symbol, now, previousQty, nextTarget) {
  if (!state.symbolOpenedAt) state.symbolOpenedAt = {};
  if (previousQty === 0 && nextTarget !== 0) {
    state.symbolOpenedAt[symbol] = now.toISOString();
  }
  if (nextTarget === 0) delete state.symbolOpenedAt[symbol];
}

export async function runCycle({
  api,
  state,
  commit8,
  dryRun = false,
  now = new Date(),
  fetchImpl,
  sleepImpl = sleep,
} = {}) {
  assertCommit8(commit8);
  const catalogList = await loadCatalog(api, dryRun);
  const catalog = catalogBySymbol(catalogList);
  for (const inst of catalogList) {
    if (!isAllowedPerpInstrument(inst)) {
      throw new Error(`Catalog contains non-perp instrument ${inst.symbol}`);
    }
  }

  const reconcile = needsReconcile(state, now);
  let snapshot = await loadAccountState(api, dryRun);
  if (reconcile && api && !dryRun) {
    log(`long gap ${Math.round(tickGapMs(state, now) / 1000)}s; reconciling venue state`);
    snapshot = await loadAccountState(api, dryRun);
  }
  let { account, positions, orders } = snapshot;

  const markets = await loadMarketData({ api, state, fetchImpl, now: now.getTime() });
  const marks = marksFrom(markets, positions);
  const equity = toNumber(account.equity);
  const risk = evaluateRisk({ state, account, positions, marks, now });
  await reconcileWorkingOpens({ api, state, orders, dryRun });
  const fees = evaluateFeeGuards(state, account, equity, orders);

  log(
    `equity=${equity.toFixed(2)} gross=${grossExposure(positions, marks).toFixed(2)} ` +
      `day=${state.utcDay} lock=${state.dayLockState} action=${risk.action} cap=${risk.grossCap} ` +
      `fees=${fees.todayFees.toFixed(2)} feeGuard=${fees.feeGuard} turnover=${fees.turnover.toFixed(2)}`,
  );
  if (fees.feeGuard && !state.feeGuardLogged) {
    log(`fee guard tripped: today's fees ${fees.todayFees.toFixed(2)} reached 0.20% of opening equity`);
    state.feeGuardLogged = true;
  }
  if (fees.turnoverGuard && !state.turnoverGuardLogged) {
    log(`turnover guard tripped: opening notional ${fees.turnover.toFixed(2)} reached 4x equity`);
    state.turnoverGuardLogged = true;
  }

  const placed = [];

  if (fees.feeGuard) {
    await cancelWorkingEntries({ api, state, orders, dryRun });
    orders = dryRun || !api ? orders.filter((o) => o.position_effect === "close" || isProtectiveStop(o)) : await api.listOrders({ status: "open" });
  }

  if (risk.flatten) {
    const result = await cancelThenFlatten({
      orders,
      cancelOrder: dryRun || !api ? async (id) => ({ id, dryRun: true }) : (id) => api.cancelOrder(id),
      refreshOrders: dryRun || !api ? async () => [] : () => api.listOrders({ status: "open" }),
      flatten: async () => {
        const livePositions = dryRun || !api ? positions : await api.listPositions();
        const intents = flattenIntents(livePositions, markets, catalog, equity);
        const liveOpen = dryRun || !api ? [] : await api.listOrders({ status: "open" });
        const { send } = filterSendable(intents, liveOpen);
        const out = [];
        for (const intent of send) {
          if (!intent.reduceOnly) continue;
          out.push(await submitIntent({ api, intent, state, commit8, catalog, dryRun }));
        }
        return { orders: out };
      },
      log,
      sleepImpl,
    });
    state.lastTargets = Object.fromEntries(ALLOWED_PERPS.map((s) => [s, 0]));
    state.lastCycleAt = now.toISOString();
    return { risk, markets, placed: result.flattenResult?.orders ?? [], flatten: result };
  }

  const riskExit = risk.action === "delever" || risk.action === "trim";
  if (riskExit) {
    await cancelWorkingEntries({ api, state, orders, dryRun });
    await cancelPassiveExits({ api, state, orders, dryRun });
    orders = dryRun || !api ? [] : await api.listOrders({ status: "open" });
  }

  const allowRebalance = shouldRebalance(state, now.getTime()) || riskExit;
  const strategy = buildStrategyTargets({
    markets,
    positions,
    equity,
    grossCap: risk.grossCap,
    state,
    now: now.getTime(),
    riskStop: risk.action === "delever" || risk.action === "trim",
    allowRebalance,
  });
  let targets = enforceTargetGuards(strategy.targets, {
    equity,
    grossCap: risk.grossCap,
    haltNewEntries: false,
  });
  if (risk.haltNewEntries) {
    targets = Object.fromEntries(ALLOWED_PERPS.map((s) => [s, 0]));
  }
  if (!allowRebalance) {
    targets = { ...(state.lastTargets && Object.keys(state.lastTargets).length ? state.lastTargets : strategy.currentNotionals) };
  }

  const qtyMap = currentQtyMap(positions);
  const planned = [];
  if (allowRebalance || risk.action === "delever" || risk.action === "trim") {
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
      planned.push(...sameTickOrders(ordersForSymbol));
    }
  }

  placed.push(
    ...(await manageWorkingLimits({
      api,
      state,
      orders,
      positions,
      markets,
      catalog,
      commit8,
      dryRun,
      now,
      equity,
      targets,
      feeGuard: fees.feeGuard,
      haltNewEntries: risk.haltNewEntries,
      riskAction: risk.action,
      fetchImpl,
    })),
  );
  if (!dryRun && api) {
    orders = await api.listOrders({ status: "open" });
    positions = await api.listPositions();
  }

  const freshMarkets = await refreshBooks(markets, { fetchImpl });
  Object.assign(markets, freshMarkets);
  const priced = [];
  for (const intent of planned) {
    const inst = catalog.get(intent.symbol);
    const decorated = decorateEntryIntent(intent, markets[intent.symbol], inst, { riskExit });
    if (decorated.skip) {
      log(`defer ${intent.symbol} ${intent.side}: ${decorated.skipReason}`);
      continue;
    }
    priced.push(decorated);
  }

  const liveOpen = openStrategyOrders(orders);
  const { send, skipped } = filterSendable(priced, liveOpen);
  if (skipped.length) {
    log(`pending guard skipped ${[...new Set(skipped.map((s) => s.symbol))].join(", ")}`);
  }

  const resized = new Set(send.map((s) => s.symbol));
  for (const symbol of resized) {
    await cancelSymbolStop({ api, orders, symbol, dryRun });
  }

  for (const intent of send) {
    if (intent.reduceOnly !== true && (risk.haltNewEntries || fees.blockOpens)) continue;
    if (!intent.reduceOnly) {
      const notional = Math.abs(intent.qty * (markets[intent.symbol]?.mark || 0));
      if (notional > equity * RISK.venueOpenOrderFrac) {
        log(`refusing oversized open ${intent.symbol} notional=${notional.toFixed(2)}`);
        continue;
      }
      if (wouldExceedTurnover(state, equity, notional, orders)) {
        log(`turnover cap blocks open ${intent.symbol} notional=${notional.toFixed(2)}`);
        continue;
      }
    }
    const result = await submitIntent({ api, intent, state, commit8, catalog, dryRun });
    placed.push(result);
    if (intent.type === "limit") {
      if (!state.workingLimits) state.workingLimits = {};
      const prev = state.workingLimits[intent.symbol];
      state.workingLimits[intent.symbol] = {
        kind: intent.reduceOnly ? "exit" : "entry",
        placedAt: prev?.placedAt || now.toISOString(),
        reposts: prev?.reposts || 0,
        targetNotional: targets[intent.symbol] || 0,
      };
    }
    if (!intent.reduceOnly) {
      trackWorkingOpen(state, {
        clientOrderId: result?.order?.client_order_id,
        id: result?.order?.id,
        symbol: intent.symbol,
        qty: intent.qty,
        price: intent.limitPrice || markets[intent.symbol]?.mark,
      });
    }
    rememberOpen(state, intent.symbol, now, qtyMap[intent.symbol], targets[intent.symbol] || 0);
  }

  if (allowRebalance) state.lastRebalanceAt = now.toISOString();

  const latestPositions = dryRun || !api ? positions : await api.listPositions();
  const latestOrders = dryRun || !api ? orders : await api.listOrders({ status: "open" });
  placed.push(
    ...(await syncProtectiveStops({
      api,
      state,
      positions: latestPositions,
      orders: latestOrders,
      markets,
      catalog,
      equity,
      commit8,
      dryRun,
    })),
  );

  state.lastTargets = targets;
  state.lastCycleAt = now.toISOString();
  return { risk, strategy, targets, placed, skipped, reconciled: reconcile };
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
