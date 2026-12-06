import type { PaycrestV2Client } from "../client.js";
import type { V2CreateOrderPayload, V2RecipientMetadata } from "../types.js";

export interface PaycrestToolDef {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly parameters: Record<string, unknown>;
}

export const PAYCREST_TOOL_DEFS: readonly PaycrestToolDef[] = [
  {
    name: "paycrest_get_tokens",
    description: "List supported Paycrest v2 stablecoins, chains, decimals, contract addresses, and static network fees.",
    readOnly: true,
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "paycrest_get_currencies",
    description: "List supported African fiat currencies and live indicative buy/sell rates.",
    readOnly: true,
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "paycrest_get_institutions",
    description: "List supported banks and mobile money providers for a 3-letter fiat currency code (e.g. NGN, KES, GHS, UGX, TZS, ZMW, RWF).",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        currency_code: { type: "string", description: "3-letter ISO currency code, e.g. NGN or KES" },
      },
      required: ["currency_code"],
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_get_rates",
    description: "Fetch live Paycrest v2 buy/sell quotes and ranked providerIds queue for a corridor.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        network: { type: "string", description: "Chain slug, e.g. base, polygon, solana, tron" },
        token: { type: "string", description: "Token symbol, e.g. USDC, USDT, CNGN" },
        amount: { type: "string", description: "Positive decimal token notional, e.g. 100" },
        fiat: { type: "string", description: "3-letter fiat currency code, e.g. NGN" },
        side: { type: "string", enum: ["buy", "sell"] },
        provider_id: { type: "string", description: "Optional 8-letter provider ID pin" },
      },
      required: ["network", "token", "amount", "fiat"],
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_verify_account",
    description: "Verify a bank or mobile-money account and resolve the canonical account holder name via POST /v2/verify-account.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        institution: { type: "string", description: "Institution code from paycrest_get_institutions (e.g. GTBINGLA, SAFAKEPC)" },
        accountIdentifier: { type: "string", description: "Bank account number, mobile number, Till, or Paybill account" },
        metadata: {
          type: "object",
          properties: {
            channel: { type: "string", enum: ["Mobile", "Till", "Paybill"] },
            businessNumber: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      required: ["institution", "accountIdentifier"],
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_list_orders",
    description: "List Sender payment orders with optional pagination, search, and date filters.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
        search: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_get_order",
    description: "Fetch live status, providerAccount, paymentReference, and txHash for a Paycrest v2 order ID.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Paycrest order ID" },
      },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_list_webhook_deliveries",
    description: "Inspect recent Paycrest v2 webhook deliveries and failure logs.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "success", "failed", "expired"] },
        order_id: { type: "string" },
        event: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paycrest_create_order",
    description: "Create a live mainnet Paycrest v2 off-ramp or on-ramp payment order (money-moving write action).",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        amount: { type: "string" },
        amountIn: { type: "string", enum: ["crypto", "fiat"] },
        rate: { type: "string" },
        reference: { type: "string" },
        source: { type: "object" },
        destination: { type: "object" },
      },
      required: ["amount", "source", "destination"],
      additionalProperties: true,
    },
  },
  {
    name: "paycrest_retry_webhook_delivery",
    description: "Replay a recorded Paycrest v2 webhook delivery.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        delivery_id: { type: "string" },
        sync: { type: "boolean" },
      },
      required: ["delivery_id"],
      additionalProperties: false,
    },
  },
];

export interface AdapterFilterOptions {
  readonly readOnlyOnly?: boolean;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

export function filterTools(opts: AdapterFilterOptions = {}): PaycrestToolDef[] {
  const include = opts.include ? new Set(opts.include) : null;
  const exclude = opts.exclude ? new Set(opts.exclude) : null;
  return PAYCREST_TOOL_DEFS.filter((t) => {
    if (opts.readOnlyOnly && !t.readOnly) return false;
    if (include && !include.has(t.name)) return false;
    if (exclude && exclude.has(t.name)) return false;
    return true;
  });
}

export async function dispatchPaycrestTool(
  client: PaycrestV2Client,
  name: string,
  args: Record<string, unknown>,
  opts: AdapterFilterOptions = {},
): Promise<unknown> {
  const allowed = filterTools(opts);
  if (!allowed.some((t) => t.name === name)) {
    throw new Error(`Tool "${name}" is not enabled under the current adapter policy`);
  }

  switch (name) {
    case "paycrest_get_tokens":
      return client.getTokens();
    case "paycrest_get_currencies":
      return client.getCurrencies();
    case "paycrest_get_institutions":
      return client.getInstitutions(String(args["currency_code"] ?? ""));
    case "paycrest_get_rates":
      return client.getRates({
        network: String(args["network"] ?? ""),
        token: String(args["token"] ?? ""),
        amount: String(args["amount"] ?? ""),
        fiat: String(args["fiat"] ?? ""),
        side: args["side"] as "buy" | "sell" | undefined,
        providerId: typeof args["provider_id"] === "string" ? args["provider_id"] : undefined,
      });
    case "paycrest_verify_account":
      return client.verifyAccount({
        institution: String(args["institution"] ?? ""),
        accountIdentifier: String(args["accountIdentifier"] ?? ""),
        metadata: args["metadata"] as V2RecipientMetadata | undefined,
      });
    case "paycrest_list_orders":
      return client.listOrders({
        page: typeof args["page"] === "number" ? args["page"] : undefined,
        pageSize: typeof args["pageSize"] === "number" ? args["pageSize"] : undefined,
        search: typeof args["search"] === "string" ? args["search"] : undefined,
        from: typeof args["from"] === "string" ? args["from"] : undefined,
        to: typeof args["to"] === "string" ? args["to"] : undefined,
      });
    case "paycrest_get_order":
      return client.getOrder(String(args["order_id"] ?? ""));
    case "paycrest_list_webhook_deliveries":
      return client.listWebhookDeliveries({
        status: args["status"] as "pending" | "success" | "failed" | "expired" | undefined,
        order_id: typeof args["order_id"] === "string" ? args["order_id"] : undefined,
        event: typeof args["event"] === "string" ? args["event"] : undefined,
      });
    case "paycrest_create_order":
      return client.createOrder(args as unknown as V2CreateOrderPayload);
    case "paycrest_retry_webhook_delivery":
      return client.retryWebhookDelivery(String(args["delivery_id"] ?? ""), {
        sync: Boolean(args["sync"]),
      });
    default:
      throw new Error(`Unknown Paycrest tool "${name}"`);
  }
}

/** OpenAI Chat Completions / Responses function tool format. */
export function toOpenAITools(opts: AdapterFilterOptions = {}) {
  return filterTools(opts).map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export async function executeOpenAIToolCall(
  client: PaycrestV2Client,
  toolCall: { readonly id: string; readonly function: { readonly name: string; readonly arguments: string } },
  opts: AdapterFilterOptions = {},
) {
  const args = toolCall.function.arguments ? (JSON.parse(toolCall.function.arguments) as Record<string, unknown>) : {};
  const result = await dispatchPaycrestTool(client, toolCall.function.name, args, opts);
  return {
    role: "tool" as const,
    tool_call_id: toolCall.id,
    content: JSON.stringify(result),
  };
}

/** Anthropic Messages API tool definitions. */
export function toAnthropicTools(opts: AdapterFilterOptions = {}) {
  return filterTools(opts).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

export async function executeAnthropicToolUse(
  client: PaycrestV2Client,
  block: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> },
  opts: AdapterFilterOptions = {},
) {
  const result = await dispatchPaycrestTool(client, block.name, block.input ?? {}, opts);
  return {
    type: "tool_result" as const,
    tool_use_id: block.id,
    content: JSON.stringify(result),
  };
}

/** Vercel AI SDK / JS agent-loop tool map. */
export function createAgentToolMap(client: PaycrestV2Client, opts: AdapterFilterOptions = {}) {
  const map: Record<
    string,
    {
      readonly description: string;
      readonly readOnly: boolean;
      readonly parameters: Record<string, unknown>;
      readonly execute: (args: Record<string, unknown>) => Promise<unknown>;
    }
  > = {};
  for (const t of filterTools(opts)) {
    map[t.name] = {
      description: t.description,
      readOnly: t.readOnly,
      parameters: t.parameters,
      execute: (args) => dispatchPaycrestTool(client, t.name, args, opts),
    };
  }
  return map;
}
