/**
 * HTTP helper with 429/503 Retry-After handling and exponential backoff.
 */

const DEFAULT_TIMEOUT_MS = 20_000;

export function parseRetryAfterMs(headerValue, fallbackMs) {
  if (headerValue === null || headerValue === undefined || headerValue === "") {
    return fallbackMs;
  }
  const asNumber = Number(headerValue);
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return Math.max(0, asNumber * 1000);
  }
  const asDate = Date.parse(headerValue);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return fallbackMs;
}

export function backoffMs(attempt, baseMs = 500, capMs = 30_000) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * Math.min(250, exp * 0.2));
  return exp + jitter;
}

export async function sleep(ms) {
  const wait = Math.max(0, ms);
  if (wait === 0) return;
  await new Promise((resolve) => setTimeout(resolve, wait));
}

export class HttpError extends Error {
  constructor(message, { status, body, headers, url } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
    this.headers = headers;
    this.url = url;
  }
}

async function readBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function requestJson(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 5,
    retryOn = [429, 503],
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
  } = options;

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const parsed = await readBody(response);
      if (response.ok) {
        return { status: response.status, headers: response.headers, body: parsed };
      }
      const retryable = retryOn.includes(response.status);
      if (retryable && attempt < retries) {
        const retryAfter = parseRetryAfterMs(
          response.headers.get("retry-after") ?? response.headers.get("Retry-After"),
          backoffMs(attempt),
        );
        await sleepImpl(retryAfter);
        continue;
      }
      const message =
        (parsed && typeof parsed === "object" && parsed.message) ||
        `HTTP ${response.status} for ${method} ${url}`;
      throw new HttpError(message, {
        status: response.status,
        body: parsed,
        headers: response.headers,
        url,
      });
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (err instanceof HttpError) throw err;
      if (attempt < retries) {
        await sleepImpl(backoffMs(attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastError ?? new Error(`Request failed: ${url}`);
}
