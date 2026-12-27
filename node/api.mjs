import { requestJson, HttpError } from "./http.mjs";

export function createApi({ baseUrl, apiKey, fetchImpl, sleepImpl } = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");

  function headers(extra = {}) {
    const h = {
      Accept: "application/json",
      ...extra,
    };
    if (apiKey) h.Authorization = `Bearer ${apiKey}`;
    return h;
  }

  async function call(path, options = {}) {
    const url = path.startsWith("http") ? path : `${root}${path}`;
    return requestJson(url, {
      ...options,
      headers: headers(options.headers),
      fetchImpl,
      sleepImpl,
    });
  }

  async function get(path) {
    const { body } = await call(path, { method: "GET" });
    return body;
  }

  async function listInstruments({ assetClass = "crypto", instrumentType } = {}) {
    const items = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const params = new URLSearchParams();
      if (assetClass) params.set("asset_class", assetClass);
      if (instrumentType) params.set("instrument_type", instrumentType);
      params.set("limit", "100");
      if (cursor) params.set("cursor", cursor);
      const body = await get(`/v1/instruments?${params.toString()}`);
      const batch = Array.isArray(body) ? body : body?.items ?? [];
      items.push(...batch);
      if (!body?.has_more || !body?.next_cursor) break;
      cursor = body.next_cursor;
    }
    return items;
  }

  async function getInstrument(symbol) {
    return get(`/v1/instruments/${encodeURIComponent(symbol)}`);
  }

  async function getAccount() {
    return get("/v1/account");
  }

  async function listPositions() {
    const body = await get("/v1/positions");
    if (Array.isArray(body)) return body;
    return body?.items ?? [];
  }

  async function listOrders({ status = "open", symbol, clientOrderId } = {}) {
    const items = [];
    let after;
    for (let page = 0; page < 20; page += 1) {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (symbol) params.set("symbol", symbol);
      if (clientOrderId) params.set("client_order_id", clientOrderId);
      params.set("limit", "100");
      if (after !== undefined) params.set("after", String(after));
      const body = await get(`/v1/orders?${params.toString()}`);
      const batch = Array.isArray(body) ? body : body?.items ?? [];
      items.push(...batch);
      if (!body?.has_more || body?.next_cursor === undefined || body?.next_cursor === null) break;
      after = body.next_cursor;
    }
    return items;
  }

  async function placeOrder(order) {
    const { body } = await call("/v1/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: order,
    });
    return body;
  }

  async function cancelOrder(orderId) {
    const { body } = await call(`/v1/orders/${encodeURIComponent(orderId)}`, {
      method: "DELETE",
    });
    return body;
  }

  async function tryGetQuotes(symbols) {
    const attempts = [];
    if (symbols?.length) {
      attempts.push(`/v1/quotes?symbols=${encodeURIComponent(symbols.join(","))}`);
    }
    attempts.push("/v1/quotes");
    for (const path of attempts) {
      try {
        return await get(path);
      } catch (err) {
        if (err instanceof HttpError && (err.status === 404 || err.status === 405)) continue;
        if (err instanceof HttpError && err.status === 401) continue;
        throw err;
      }
    }
    return null;
  }

  return {
    baseUrl: root,
    listInstruments,
    getInstrument,
    getAccount,
    listPositions,
    listOrders,
    placeOrder,
    cancelOrder,
    tryGetQuotes,
  };
}

/**
 * Normalize predicted.gg quote payloads if a future route or instrument mark appears.
 * Supported shapes:
 *  - { items: [{ symbol, mark_price|mark|mid|last|price, bid, ask }] }
 *  - { quotes: { [symbol]: {...} } }
 *  - [{ symbol, ... }]
 */
export function parsePredictedQuotes(payload) {
  const out = {};
  if (!payload) return out;

  const rows = [];
  if (Array.isArray(payload)) rows.push(...payload);
  else if (Array.isArray(payload.items)) rows.push(...payload.items);
  else if (Array.isArray(payload.quotes)) rows.push(...payload.quotes);
  else if (payload.quotes && typeof payload.quotes === "object") {
    for (const [symbol, quote] of Object.entries(payload.quotes)) {
      rows.push({ symbol, ...(quote || {}) });
    }
  } else if (typeof payload === "object") {
    for (const [symbol, quote] of Object.entries(payload)) {
      if (quote && typeof quote === "object" && (quote.symbol || symbol.includes("-"))) {
        rows.push({ symbol: quote.symbol || symbol, ...quote });
      }
    }
  }

  for (const row of rows) {
    const symbol = row.symbol;
    if (!symbol) continue;
    const bid = num(row.bid ?? row.bid_price ?? row.bidPrice);
    const ask = num(row.ask ?? row.ask_price ?? row.askPrice);
    const mark = num(
      row.mark_price ?? row.markPrice ?? row.mark ?? row.mid ?? row.mid_price ?? row.last ?? row.price,
    );
    const mid = mark || (bid && ask ? (bid + ask) / 2 : bid || ask);
    if (!(mid > 0)) continue;
    out[symbol] = {
      symbol,
      bid: bid || mid,
      ask: ask || mid,
      mark: mid,
      source: "predicted",
    };
  }
  return out;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
