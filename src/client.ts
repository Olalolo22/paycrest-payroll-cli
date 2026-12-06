import type {
  V2CreateOrderPayload,
  V2Currency,
  V2Institution,
  V2Order,
  V2RateQuote,
  V2RecipientMetadata,
  V2Token,
  V2WebhookDelivery,
} from "./types.js";

export const PAYCREST_API_ORIGIN = "https://api.paycrest.io";

const SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ORDER_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export class PaycrestApiError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly data?: unknown;

  constructor(message: string, status: number, opts?: { retryAfterMs?: number; data?: unknown }) {
    super(message);
    this.name = "PaycrestApiError";
    this.status = status;
    this.retryAfterMs = opts?.retryAfterMs;
    this.data = opts?.data;
  }
}

export interface PaycrestV2ClientOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly allowCustomHost?: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetchImpl?: typeof fetch;
}

export function validateApiBaseUrl(baseUrl: string, allowCustomHost: boolean = false): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid Paycrest API baseUrl: "${baseUrl}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("baseUrl must not contain embedded credentials");
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(allowCustomHost && isLoopback && parsed.protocol === "http:")) {
    throw new Error(`baseUrl must use https:// (got ${parsed.protocol})`);
  }
  if (!allowCustomHost && parsed.hostname !== "api.paycrest.io") {
    throw new Error(
      `Refusing untrusted Paycrest API host "${parsed.hostname}" to protect PAYCREST_API_KEY. Set allowCustomHost: true only for trusted endpoints.`,
    );
  }
  return parsed.origin;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs, 300) * 1000;
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(dateMs - nowMs, 300_000));
  }
  return undefined;
}

function assertPathSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SEGMENT_RE.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return trimmed;
}

function assertOrderId(orderId: string): string {
  const trimmed = orderId.trim();
  if (!ORDER_ID_RE.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid Paycrest order/delivery ID: "${orderId}"`);
  }
  return trimmed;
}

const TERMINAL_ORDER_STATUSES = new Set(["settled", "refunded", "expired", "cancelled"]);

export class PaycrestV2Client {
  readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PaycrestV2ClientOptions = {}) {
    this.baseUrl = validateApiBaseUrl(
      options.baseUrl ?? PAYCREST_API_ORIGIN,
      options.allowCustomHost ?? false,
    );
    this.apiKey = options.apiKey?.trim() || undefined;
    const timeout = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error("timeoutMs must be a positive finite number");
    }
    this.timeoutMs = timeout;
    const maxBytes = options.maxResponseBytes ?? 5 * 1024 * 1024;
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error("maxResponseBytes must be a positive integer");
    }
    this.maxResponseBytes = maxBytes;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { readonly auth?: boolean; readonly body?: unknown; readonly query?: Record<string, string | number | boolean | undefined> } = {},
  ): Promise<T> {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new Error(`Invalid API path: "${path}"`);
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.auth) {
      if (!this.apiKey) {
        throw new Error("PAYCREST_API_KEY is required for authenticated Paycrest v2 Sender endpoints");
      }
      headers["API-Key"] = this.apiKey;
    }
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyText = JSON.stringify(opts.body);
    }

    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl) {
      throw new Error("Refusing request whose resolved origin differs from configured baseUrl");
    }
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
      }
    }

    const res = await this.fetchImpl(url.toString(), {
      method,
      headers,
      body: bodyText,
      redirect: "error", // Never forward API-Key across HTTP redirects.
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const rawText = await res.text();
    if (Buffer.byteLength(rawText, "utf8") > this.maxResponseBytes) {
      throw new PaycrestApiError(
        `Response exceeded maxResponseBytes (${this.maxResponseBytes})`,
        res.status,
      );
    }

    let parsed: { status?: string; message?: string; data?: T };
    try {
      parsed = JSON.parse(rawText) as { status?: string; message?: string; data?: T };
    } catch {
      throw new PaycrestApiError(`Paycrest returned non-JSON HTTP ${res.status}`, res.status);
    }

    if (!res.ok || parsed.status === "error") {
      throw new PaycrestApiError(
        parsed.message ?? `Paycrest HTTP ${res.status}`,
        res.status,
        {
          retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
          data: parsed.data,
        },
      );
    }
    return parsed.data as T;
  }

  // ---- Public v2 Discovery & Quoting (no API key required) ----

  async getTokens(): Promise<V2Token[]> {
    return this.request<V2Token[]>("GET", "/v2/tokens");
  }

  async getCurrencies(): Promise<V2Currency[]> {
    return this.request<V2Currency[]>("GET", "/v2/currencies");
  }

  async getInstitutions(currencyCode: string): Promise<V2Institution[]> {
    const code = assertPathSegment(currencyCode.toUpperCase(), "currencyCode");
    return this.request<V2Institution[]>("GET", `/v2/institutions/${code}`);
  }

  async getPubkey(): Promise<string> {
    return this.request<string>("GET", "/v2/pubkey");
  }

  async getRates(params: {
    readonly network: string;
    readonly token: string;
    readonly amount: string;
    readonly fiat: string;
    readonly side?: "buy" | "sell";
    readonly providerId?: string;
    readonly limit?: 1 | 2 | 3;
  }): Promise<V2RateQuote> {
    const network = assertPathSegment(params.network.toLowerCase(), "network");
    const token = assertPathSegment(params.token.toUpperCase(), "token");
    const amount = assertPathSegment(params.amount, "amount");
    const fiat = assertPathSegment(params.fiat.toUpperCase(), "fiat");

    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount) || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
      throw new Error(`Invalid rate amount: "${params.amount}"`);
    }
    if (params.providerId && !/^[A-Za-z]{8}$/.test(params.providerId)) {
      throw new Error(`providerId must be 8 alphabetic characters (got "${params.providerId}")`);
    }

    return this.request<V2RateQuote>(
      "GET",
      `/v2/rates/${network}/${token}/${amount}/${fiat}`,
      {
        query: {
          side: params.side,
          provider_id: params.providerId,
          limit: params.limit,
        },
      },
    );
  }

  // ---- Authenticated v2 Sender Endpoints (API-Key required) ----

  async verifyAccount(params: {
    readonly institution: string;
    readonly accountIdentifier: string;
    readonly metadata?: V2RecipientMetadata;
  }): Promise<string> {
    return this.request<string>("POST", "/v2/verify-account", {
      auth: true,
      body: params,
    });
  }

  async createOrder(payload: V2CreateOrderPayload): Promise<V2Order> {
    return this.request<V2Order>("POST", "/v2/sender/orders", {
      auth: true,
      body: payload,
    });
  }

  async getOrder(orderId: string): Promise<V2Order> {
    const id = assertOrderId(orderId);
    return this.request<V2Order>("GET", `/v2/sender/orders/${id}`, { auth: true });
  }

  async listOrders(query?: {
    readonly page?: number;
    readonly pageSize?: number;
    readonly ordering?: string;
    readonly search?: string;
    readonly from?: string;
    readonly to?: string;
  }): Promise<{ readonly orders?: V2Order[]; readonly total?: number; readonly [k: string]: unknown }> {
    return this.request("GET", "/v2/sender/orders", { auth: true, query });
  }

  /**
   * Polls `GET /v2/sender/orders/{id}` with bounded deadline, transient 5xx/429 retry,
   * and optional stop-on-validated (useful for off-ramp fiat payout confirmation).
   */
  async watchOrder(
    orderId: string,
    opts: {
      readonly pollIntervalMs?: number;
      readonly maxWaitMs?: number;
      readonly stopOnValidated?: boolean;
      readonly onStatus?: (order: V2Order) => void;
    } = {},
  ): Promise<{ readonly order: V2Order | null; readonly reachedTerminal: boolean; readonly polls: number }> {
    const pollIntervalMs = Math.max(2_000, Math.min(opts.pollIntervalMs ?? 3_000, 30_000));
    const maxWaitMs = Math.max(5_000, Math.min(opts.maxWaitMs ?? 900_000, 3_600_000));
    const deadline = Date.now() + maxWaitMs;
    let lastOrder: V2Order | null = null;
    let lastStatus = "";
    let polls = 0;
    let backoffMs = pollIntervalMs;

    while (Date.now() < deadline) {
      polls++;
      try {
        const order = await this.getOrder(orderId);
        lastOrder = order;
        backoffMs = pollIntervalMs;
        if (order.status !== lastStatus) {
          lastStatus = order.status;
          opts.onStatus?.(order);
        }
        const st = order.status.toLowerCase();
        if (
          TERMINAL_ORDER_STATUSES.has(st) ||
          (opts.stopOnValidated && st === "validated" && order.direction !== "onramp")
        ) {
          return { order, reachedTerminal: true, polls };
        }
      } catch (err) {
        if (err instanceof PaycrestApiError && (err.status === 429 || err.status >= 500)) {
          const wait = err.retryAfterMs ?? Math.min(backoffMs * 2, 60_000);
          backoffMs = wait;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await new Promise((r) => setTimeout(r, Math.min(wait, remaining)));
          continue;
        }
        throw err;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
    }

    return { order: lastOrder, reachedTerminal: false, polls };
  }

  // ---- Authenticated v2 Webhook Delivery Inspection & Replay ----

  async listWebhookDeliveries(query?: {
    readonly status?: "pending" | "success" | "failed" | "expired";
    readonly event?: string;
    readonly order_id?: string;
    readonly from?: string;
    readonly to?: string;
  }): Promise<V2WebhookDelivery[]> {
    return this.request<V2WebhookDelivery[]>("GET", "/v2/sender/webhooks", {
      auth: true,
      query,
    });
  }

  async getWebhookDelivery(deliveryId: string): Promise<V2WebhookDelivery> {
    const id = assertOrderId(deliveryId);
    return this.request<V2WebhookDelivery>("GET", `/v2/sender/webhooks/${id}`, { auth: true });
  }

  async retryWebhookDelivery(
    deliveryId: string,
    opts: { readonly sync?: boolean } = {},
  ): Promise<unknown> {
    const id = assertOrderId(deliveryId);
    return this.request("POST", `/v2/sender/webhooks/${id}/retry`, {
      auth: true,
      query: opts.sync ? { sync: true } : undefined,
    });
  }
}
