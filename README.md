# paycrest-payroll-cli

Independent **zero-dependency** TypeScript SDK, crash-safe African-fiat CSV payroll CLI (`paycrest-payroll`), webhook devkit, and AI framework adapters built cleanly against [Paycrest's public v2 API](https://docs.paycrest.io/implementation-guides/sender-api-integration) (`https://api.paycrest.io/v2`).

> **Community tool notice:** Built and maintained independently by [Olu (`Olalolo22`)](https://github.com/Olalolo22), not affiliated with or endorsed by Paycrest. Written independently under MIT against Paycrest's public v2 API docs, with zero runtime dependencies. Paycrest runs on mainnet only — always test with small amounts first.

---

## Features

- **Hardened Zero-Dependency Paycrest v2 SDK (`PaycrestV2Client`)**
  - Host-allowlisted HTTPS endpoint guard (`https://api.paycrest.io` by default) so a poisoned environment variable cannot exfiltrate `PAYCREST_API_KEY`.
  - Enforces `redirect: "error"` so custom `API-Key` headers are never forwarded across HTTP redirects.
  - Strict path-segment & order-ID validation (rejects `.`/`..` dot-segment normalization), configurable `AbortSignal.timeout`, bounded response size, and RFC 9110 `Retry-After` parsing.
  - Typed methods for every public and Sender v2 endpoint: `getTokens`, `getCurrencies`, `getInstitutions`, `getPubkey`, `getRates`, `verifyAccount`, `createOrder`, `getOrder`, `listOrders`, `watchOrder` (with transient 5xx/429 backoff + optional `stopOnValidated`), and webhook delivery inspection/replay (`listWebhookDeliveries`, `getWebhookDelivery`, `retryWebhookDelivery`).
- **Crash-Safe African-Fiat CSV Payroll Runner (`paycrest-payroll batch`)**
  - Supports all **7 live Paycrest corridors**: `NGN`, `KES` (Bank + M-Pesa `Mobile`, `Till`, and `Paybill` with `business_number`), `GHS`, `UGX`, `TZS`, `ZMW`, and `RWF`.
  - Auto-detects `,`, `;`, and `\t` delimiters, validates bank/mobile institution codes live against `/v2/institutions/{fiat}`, prefetches rates and ranked `providerIds` via `/v2/rates`, verifies recipient names via `POST /v2/verify-account`, and enforces `--max-total` before creating any order.
  - Atomically persists a `0600` `.run.json` journal before and after every row (`pending` → `creating` → `awaiting_funding` → `validated` → `settled` / `refunded` / `expired` / `compliance_hold` / `failed`), reconciling interrupted `creating` rows via deterministic `reference` lookup on `resume` so no row is blindly double-created.
  - Formula-injection-safe CSV receipt export (`batch export`) including `paymentReference`, `receiveAddress`, `amountToTransfer`, and `txHash`.
- **Webhook Devkit (`paycrest-payroll webhook`)**
  - Constant-time HMAC-SHA256 `verifyWebhookSignature` / `signWebhookPayload` / `parseWebhookEvent` with strict string validation and event-first lifecycle classification (properly separating `payment_order.compliance_hold` and off-ramp vs on-ramp `validated`).
- **AI Framework Adapters (`paycrest-payroll-cli/adapters`)**
  - Ready-made tool schemas and dispatchers for **OpenAI** (`toOpenAITools`, `executeOpenAIToolCall`), **Anthropic Claude** (`toAnthropicTools`, `executeAnthropicToolUse`), and **Vercel AI SDK / JS agent loops** (`createAgentToolMap`), with `readOnlyOnly: true` safety filtering.

---

## Install & Build

Requires **Node.js 22+**.

```bash
git clone https://github.com/Olalolo22/paycrest-payroll-cli.git
cd paycrest-payroll-cli
npm install
npm run build
npm test
```

For authenticated Sender commands (`verify-account`, `orders`, `batch run`, `webhook deliveries`):

```bash
export PAYCREST_API_KEY="your-sender-api-key"
export PAYCREST_API_SECRET="your-webhook-secret" # optional, for webhook sign/verify
```

---

## CLI Quickstart

### Public Discovery & Dry-Run Planning (No API Key Required)

```bash
# 1. List live tokens & African fiat currencies
node dist/cli.js tokens --network base
node dist/cli.js currencies

# 2. Search live banks / mobile money institutions
node dist/cli.js institutions NGN --search guaranty
node dist/cli.js institutions KES --search m-pesa

# 3. Fetch live corridor rates + ranked providerIds
node dist/cli.js rates --network base --token USDC --amount 100 --fiat NGN

# 4. Dry-run a multi-corridor African payroll CSV against live institutions & rates
node dist/cli.js batch plan examples/african-payroll.csv --network base --token USDC --max-total 1000
```

### Live Batch Execution & Webhook Tooling

```bash
# Verify a bank or M-Pesa account before running
node dist/cli.js verify-account GTBINGLA 0123456789

# Execute crash-safe batch order creation (requires --yes)
node dist/cli.js batch run examples/african-payroll.csv \
  --network base --token USDC --refund-address 0xYourRefundWallet --max-total 1000 --yes

# Inspect, sync, resume, and export sanitized receipts CSV
node dist/cli.js batch status runs/paycrest-xxxx.run.json --sync
node dist/cli.js batch resume runs/paycrest-xxxx.run.json --retry-failed --yes
node dist/cli.js batch export runs/paycrest-xxxx.run.json --out receipts.csv

# Sign, verify, inspect, or replay Paycrest v2 webhooks
node dist/cli.js webhook sign --payload '{"event":"payment_order.settled","data":{"id":"ord_1","status":"settled"}}' --secret test
node dist/cli.js webhook deliveries --status failed --json
```

---

## SDK & AI Adapters Quickstart

```ts
import { PaycrestV2Client } from "paycrest-payroll-cli";
import {
  toOpenAITools,
  toAnthropicTools,
  createAgentToolMap,
} from "paycrest-payroll-cli/adapters";

const paycrest = new PaycrestV2Client({ apiKey: process.env.PAYCREST_API_KEY });

const rates = await paycrest.getRates({
  network: "base",
  token: "USDC",
  amount: "100",
  fiat: "NGN",
  side: "sell",
});
console.log("Sell rate:", rates.sell?.rate, "Providers:", rates.sell?.providerIds);

// Read-only AI tools block paycrest_create_order and paycrest_retry_webhook_delivery:
const openAiTools = toOpenAITools({ readOnlyOnly: true });
const claudeTools = toAnthropicTools({ readOnlyOnly: true });
const agentTools = createAgentToolMap(paycrest, { readOnlyOnly: true });
```

---

## License

MIT — see [LICENSE](./LICENSE).
