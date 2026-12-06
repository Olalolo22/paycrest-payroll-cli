#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  exportBatchReceipts,
  planBatch,
  readJournal,
  resumeBatch,
  runBatch,
  syncBatchStatuses,
} from "./batch.js";
import { PaycrestV2Client } from "./client.js";
import { parseWebhookEvent, signWebhookPayload } from "./webhook.js";

const VALUE_FLAGS = new Set([
  "network",
  "token",
  "fiat",
  "amount",
  "side",
  "provider-id",
  "refund-address",
  "max-total",
  "runs-dir",
  "sender-fee-percent",
  "sender-fee-address",
  "out",
  "channel",
  "business-number",
  "status",
  "order-id",
  "signature",
  "secret",
  "payload",
  "poll-interval-sec",
  "max-wait-sec",
  "search",
  "page",
  "page-size",
  "base-url",
]);

function parseArgs(argv: readonly string[]): {
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[++i];
          if (next === undefined) throw new Error(`Missing value for --${key}`);
          flags[key] = next;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags["help"] = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

const str = (f: Record<string, string | boolean>, k: string): string | undefined =>
  typeof f[k] === "string" ? (f[k] as string) : undefined;

const bool = (f: Record<string, string | boolean>, k: string): boolean =>
  f[k] === true || f[k] === "true";

function makeClient(flags: Record<string, string | boolean>): PaycrestV2Client {
  const baseUrl = str(flags, "base-url") ?? process.env["PAYCREST_BASE_URL"];
  return new PaycrestV2Client({
    apiKey: process.env["PAYCREST_API_KEY"],
    baseUrl,
    allowCustomHost: bool(flags, "allow-custom-host"),
  });
}

function printHelp(): void {
  console.log(`paycrest-payroll — Headless African-Fiat Payroll Runner, v2 SDK & Webhook Devkit

Public commands (no API key required):
  tokens [--network <net>] [--json]
  currencies [--json]
  institutions <NGN|KES|GHS|UGX|TZS|ZMW|RWF> [--search <term>] [--json]
  rates --network <base> --token <USDC|USDT|CNGN> --amount <100> --fiat <NGN> [--side buy|sell] [--json]

Authenticated Sender commands (export PAYCREST_API_KEY=...):
  verify-account <institution> <accountIdentifier> [--channel Mobile|Till|Paybill] [--business-number <num>] [--json]
  orders [--search <term>] [--page 1] [--page-size 20] [--json]
  order <orderId> [--json]
  watch <orderId> [--poll-interval-sec 3] [--max-wait-sec 900] [--stop-on-validated] [--json]

Crash-safe CSV batch payroll:
  batch plan <file.csv> --network <base> --token <USDC> [--max-total 1000] [--offline] [--verify-accounts] [--json]
  batch run <file.csv> --network <base> --token <USDC> --refund-address <0x...> [--max-total 1000] [--lock-rate] --yes [--json]
  batch status <runs/...run.json> [--sync] [--json]
  batch resume <runs/...run.json> [--retry-failed] --yes [--json]
  batch export <runs/...run.json> [--out receipts.csv]

Webhook devkit:
  webhook sign --payload <file.json|json> [--secret <sec>]
  webhook verify --payload <file.json|json> --signature <hex> [--secret <sec>]
  webhook deliveries [--status failed] [--order-id <id>] [--json]
  webhook retry <deliveryId> [--sync] --yes [--json]`);
}

function loadPayloadArg(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;
  return readFileSync(trimmed, "utf8");
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const asJson = bool(flags, "json");

  if (!cmd || cmd === "help" || bool(flags, "help")) {
    printHelp();
    return;
  }

  const client = makeClient(flags);

  if (cmd === "tokens") {
    const net = str(flags, "network")?.toLowerCase();
    const tokens = (await client.getTokens()).filter(
      (t) => !net || t.network.toLowerCase() === net,
    );
    if (asJson) return console.log(JSON.stringify(tokens, null, 2));
    for (const t of tokens) {
      console.log(
        `${t.network.padEnd(16)} ${t.symbol.padEnd(5)} (${t.baseCurrency}, ${t.decimals}d) fee=${t.networkFee} ${t.contractAddress}`,
      );
    }
    return;
  }

  if (cmd === "currencies") {
    const currencies = await client.getCurrencies();
    if (asJson) return console.log(JSON.stringify(currencies, null, 2));
    for (const c of currencies) {
      console.log(
        `${c.code.padEnd(4)} ${c.name.padEnd(20)} buy=${c.marketBuyRate} sell=${c.marketSellRate}`,
      );
    }
    return;
  }

  if (cmd === "institutions") {
    const fiat = positionals[1];
    if (!fiat) throw new Error("Usage: paycrest-payroll institutions <NGN|KES|GHS|...>");
    const q = str(flags, "search")?.toLowerCase();
    const list = (await client.getInstitutions(fiat)).filter(
      (i) => !q || i.name.toLowerCase().includes(q) || i.code.toLowerCase().includes(q),
    );
    if (asJson) return console.log(JSON.stringify(list, null, 2));
    for (const i of list) {
      console.log(`${i.code.padEnd(12)} ${i.name} (${i.type})`);
    }
    return;
  }

  if (cmd === "rates") {
    const network = str(flags, "network") ?? "base";
    const token = str(flags, "token") ?? "USDC";
    const amount = str(flags, "amount") ?? "100";
    const fiat = str(flags, "fiat") ?? "NGN";
    const quote = await client.getRates({
      network,
      token,
      amount,
      fiat,
      side: str(flags, "side") as "buy" | "sell" | undefined,
      providerId: str(flags, "provider-id"),
    });
    console.log(JSON.stringify(quote, null, 2));
    return;
  }

  if (cmd === "verify-account") {
    const institution = positionals[1];
    const accountIdentifier = positionals[2];
    if (!institution || !accountIdentifier) {
      throw new Error("Usage: paycrest-payroll verify-account <institution> <accountIdentifier>");
    }
    const channel = str(flags, "channel") as "Mobile" | "Till" | "Paybill" | undefined;
    const name = await client.verifyAccount({
      institution: institution.toUpperCase(),
      accountIdentifier,
      metadata: channel ? { channel, businessNumber: str(flags, "business-number") } : undefined,
    });
    console.log(asJson ? JSON.stringify({ institution, accountIdentifier, accountName: name }, null, 2) : name);
    return;
  }

  if (cmd === "orders") {
    const res = await client.listOrders({
      search: str(flags, "search"),
      page: str(flags, "page") ? Number(str(flags, "page")) : undefined,
      pageSize: str(flags, "page-size") ? Number(str(flags, "page-size")) : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "order") {
    const id = positionals[1];
    if (!id) throw new Error("Usage: paycrest-payroll order <orderId>");
    const order = await client.getOrder(id);
    console.log(JSON.stringify(order, null, 2));
    return;
  }

  if (cmd === "watch") {
    const id = positionals[1];
    if (!id) throw new Error("Usage: paycrest-payroll watch <orderId>");
    const res = await client.watchOrder(id, {
      pollIntervalMs: Number(str(flags, "poll-interval-sec") ?? "3") * 1000,
      maxWaitMs: Number(str(flags, "max-wait-sec") ?? "900") * 1000,
      stopOnValidated: bool(flags, "stop-on-validated"),
      onStatus: (o) => {
        if (!asJson) {
          console.error(`[${new Date().toISOString()}] order ${o.id} -> ${o.status}`);
        }
      },
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "batch") {
    const sub = positionals[1];
    const target = positionals[2];

    if (sub === "plan") {
      if (!target) throw new Error("Usage: paycrest-payroll batch plan <file.csv> --network base --token USDC");
      const plan = await planBatch(client, {
        csvPath: target,
        network: str(flags, "network") ?? "base",
        token: str(flags, "token") ?? "USDC",
        maxTotal: str(flags, "max-total") ? Number(str(flags, "max-total")) : undefined,
        offline: bool(flags, "offline"),
        verifyAccounts: bool(flags, "verify-accounts"),
      });
      if (asJson) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        console.log(`=== Paycrest Payroll Plan (${plan.totalRows} rows | ${plan.token} on ${plan.network}) ===`);
        for (const item of plan.items) {
          const instTag =
            item.institutionValid === true
              ? `OK (${item.institutionName})`
              : item.institutionValid === false
                ? "INVALID"
                : "offline";
          console.log(
            `  #${item.row.rowNumber} ${item.row.name} -> ${item.row.fiat} ${item.row.institution}/${item.row.accountIdentifier} [${instTag}] amt=${item.row.amount} (${item.row.amountIn}) rate=${item.sellRate ?? "-"} est=${item.estimatedCryptoAmount?.toFixed(4) ?? "?"} ${plan.token}`,
          );
          for (const w of item.warnings) console.log(`      warn: ${w}`);
        }
        console.log(`Estimated total: ${plan.estimatedTotalCrypto ?? "unknown"} ${plan.token}`);
        if (plan.errors.length > 0) {
          console.log("Errors:");
          for (const e of plan.errors) console.log(`  - ${e}`);
          process.exitCode = 1;
        }
      }
      return;
    }

    if (sub === "run") {
      if (!target) throw new Error("Usage: paycrest-payroll batch run <file.csv> --network base --token USDC --refund-address 0x... --yes");
      if (!bool(flags, "yes")) {
        throw new Error("Refusing to create live mainnet orders without --yes confirmation.");
      }
      const res = await runBatch(client, {
        csvPath: target,
        network: str(flags, "network") ?? "base",
        token: str(flags, "token") ?? "USDC",
        refundAddress: str(flags, "refund-address"),
        maxTotal: str(flags, "max-total") ? Number(str(flags, "max-total")) : undefined,
        runsDir: str(flags, "runs-dir"),
        lockRate: bool(flags, "lock-rate"),
        senderFeePercent: str(flags, "sender-fee-percent"),
        senderFeeAddress: str(flags, "sender-fee-address"),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (sub === "status") {
      if (!target) throw new Error("Usage: paycrest-payroll batch status <runs/...run.json> [--sync]");
      const journal = bool(flags, "sync") ? await syncBatchStatuses(client, target) : readJournal(target);
      if (asJson) return console.log(JSON.stringify(journal, null, 2));
      console.log(`Run ${journal.runId} (${journal.token} on ${journal.network})`);
      for (const r of journal.rows) {
        console.log(
          `  #${r.rowNumber} ${r.status.padEnd(16)} ${r.name} (${r.fiat} ${r.institution}) order=${r.orderId ?? "-"} send=${r.amountToTransfer ?? "-"} -> ${r.receiveAddress ?? "-"} ref=${r.paymentReference ?? "-"}`,
        );
      }
      return;
    }

    if (sub === "resume") {
      if (!target) throw new Error("Usage: paycrest-payroll batch resume <runs/...run.json> [--retry-failed] --yes");
      if (!bool(flags, "yes")) throw new Error("Refusing to resume live order creation without --yes.");
      const journal = await resumeBatch(client, target, {
        retryFailed: bool(flags, "retry-failed"),
        lockRate: bool(flags, "lock-rate"),
      });
      console.log(JSON.stringify(journal, null, 2));
      return;
    }

    if (sub === "export") {
      if (!target) throw new Error("Usage: paycrest-payroll batch export <runs/...run.json> [--out receipts.csv]");
      const outPath = str(flags, "out");
      const csv = exportBatchReceipts(target, outPath);
      if (outPath) {
        console.log(`Wrote sanitized receipt CSV to ${outPath}`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }

    throw new Error(`Unknown batch subcommand "${sub ?? ""}"`);
  }

  if (cmd === "webhook") {
    const sub = positionals[1];
    if (sub === "sign") {
      const payloadArg = str(flags, "payload");
      const secret = str(flags, "secret") ?? process.env["PAYCREST_API_SECRET"];
      if (!payloadArg || !secret) {
        throw new Error("Usage: paycrest-payroll webhook sign --payload <file|json> --secret <secret> (or PAYCREST_API_SECRET)");
      }
      const sig = signWebhookPayload(loadPayloadArg(payloadArg), secret);
      console.log(asJson ? JSON.stringify({ signature: sig }, null, 2) : sig);
      return;
    }

    if (sub === "verify") {
      const payloadArg = str(flags, "payload");
      const signature = str(flags, "signature");
      const secret = str(flags, "secret") ?? process.env["PAYCREST_API_SECRET"];
      if (!payloadArg || !signature || !secret) {
        throw new Error("Usage: paycrest-payroll webhook verify --payload <file|json> --signature <hex> --secret <secret>");
      }
      const event = parseWebhookEvent(loadPayloadArg(payloadArg), signature, secret);
      console.log(JSON.stringify({ valid: true, event: event.event, lifecycle: event.lifecycle, orderId: event.data.id }, null, 2));
      return;
    }

    if (sub === "deliveries") {
      const deliveries = await client.listWebhookDeliveries({
        status: str(flags, "status") as "pending" | "success" | "failed" | "expired" | undefined,
        order_id: str(flags, "order-id"),
      });
      console.log(JSON.stringify(deliveries, null, 2));
      return;
    }

    if (sub === "retry") {
      const deliveryId = positionals[2];
      if (!deliveryId) throw new Error("Usage: paycrest-payroll webhook retry <deliveryId> [--sync] --yes");
      if (!bool(flags, "yes")) throw new Error("Webhook replay requires --yes.");
      const res = await client.retryWebhookDelivery(deliveryId, { sync: bool(flags, "sync") });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    throw new Error(`Unknown webhook subcommand "${sub ?? ""}"`);
  }

  throw new Error(`Unknown command "${cmd}". Run "paycrest-payroll --help" for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
