import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createAgentToolMap,
  dispatchPaycrestTool,
  executeAnthropicToolUse,
  executeOpenAIToolCall,
  toAnthropicTools,
  toOpenAITools,
} from "../dist/adapters/index.js";
import {
  PaycrestV2Client,
  WebhookVerificationError,
  classifyWebhookEvent,
  exportBatchReceipts,
  formatReceiptsCsv,
  parsePayrollCsvText,
  parseRetryAfterMs,
  parseWebhookEvent,
  resumeBatch,
  runBatch,
  sanitizeCsvCell,
  signWebhookPayload,
  validateApiBaseUrl,
  verifyWebhookSignature,
  writeJournalAtomic,
} from "../dist/index.js";

describe("PaycrestV2Client security & protocol hardening", () => {
  it("enforces HTTPS api.paycrest.io host allowlist by default", () => {
    assert.equal(validateApiBaseUrl("https://api.paycrest.io"), "https://api.paycrest.io");
    assert.throws(() => validateApiBaseUrl("https://evil.example"), /untrusted/);
    assert.throws(() => validateApiBaseUrl("http://api.paycrest.io"), /https/);
    assert.throws(() => validateApiBaseUrl("https://user:pass@api.paycrest.io"), /credentials/);
    assert.equal(
      validateApiBaseUrl("http://127.0.0.1:8080", true),
      "http://127.0.0.1:8080",
    );
  });

  it("sets redirect:error and rejects dot-segment IDs/segments", async () => {
    let seenRedirect: RequestRedirect | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      seenRedirect = init?.redirect;
      return new Response(JSON.stringify({ status: "success", data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new PaycrestV2Client({ apiKey: "test-key", fetchImpl: fakeFetch });
    await client.getTokens();
    assert.equal(seenRedirect, "error");

    await assert.rejects(() => client.getOrder(".."), /Invalid Paycrest order/);
    await assert.rejects(() => client.getOrder("."), /Invalid Paycrest order/);
    await assert.rejects(
      () => client.getRates({ network: "..", token: "USDC", amount: "10", fiat: "NGN" }),
      /Invalid network/,
    );
  });

  it("parses numeric and HTTP-date Retry-After headers", () => {
    assert.equal(parseRetryAfterMs("0"), 0);
    assert.equal(parseRetryAfterMs("15"), 15_000);
    const future = new Date(1_800_000_010_000).toUTCString();
    assert.equal(parseRetryAfterMs(future, 1_800_000_000_000), 10_000);
  });
});

describe("Webhook HMAC verification & event-first lifecycle classification", () => {
  it("verifies valid signatures and rejects non-string secrets or tampered bodies", () => {
    const body = JSON.stringify({
      event: "payment_order.compliance_hold",
      webhookVersion: "2",
      data: { id: "ord-12345678", status: "pending", direction: "onramp" },
    });
    const secret = "whsec_live_secret_123";
    const sig = signWebhookPayload(body, secret);

    assert.equal(verifyWebhookSignature(body, sig, secret), true);
    assert.equal(verifyWebhookSignature(body, sig.toUpperCase(), secret), true);
    assert.equal(verifyWebhookSignature(`${body} `, sig, secret), false);
    assert.equal(verifyWebhookSignature(body, sig, true as unknown as string), false);
    assert.equal(verifyWebhookSignature(body, sig, {} as unknown as string), false);

    const parsed = parseWebhookEvent(body, sig, secret);
    assert.equal(parsed.lifecycle, "compliance_hold");

    assert.throws(
      () => parseWebhookEvent("{bad json", signWebhookPayload("{bad json", secret), secret),
      (err: unknown) => err instanceof WebhookVerificationError && err.code === "INVALID_PAYLOAD",
    );
  });

  it("distinguishes off-ramp validated (completed) vs on-ramp validated (in_progress)", () => {
    assert.equal(
      classifyWebhookEvent({
        event: "payment_order.validated",
        data: { id: "1", status: "validated", direction: "offramp" },
      }),
      "completed",
    );
    assert.equal(
      classifyWebhookEvent({
        event: "payment_order.validated",
        data: { id: "2", status: "validated", direction: "onramp" },
      }),
      "in_progress",
    );
  });
});

describe("CSV parsing & formula-injection neutralization", () => {
  it("auto-detects delimiters, validates KES Paybill rules, and neutralizes formulas", () => {
    const csv = [
      "name;fiat;institution;account_identifier;amount;amount_in;memo;channel;business_number",
      "=SUM(A1);NGN;GTBINGLA;0123456789;100;crypto;@cmd;;",
      "Merchant;KES;SAFAKEPC;INV-1;50;crypto;Rent;Paybill;400200",
    ].join("\n");
    const rows = parsePayrollCsvText(csv);
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.channel, "Paybill");
    assert.equal(rows[1]!.businessNumber, "400200");

    assert.equal(sanitizeCsvCell("=1+1"), "'=1+1");
    assert.equal(sanitizeCsvCell("@evil"), "'@evil");
    assert.equal(sanitizeCsvCell("+44123"), "'+44123");

    const exported = formatReceiptsCsv([
      {
        rowNumber: 1,
        reference: "ref-1",
        name: "=CMD()",
        fiat: "NGN",
        institution: "GTBINGLA",
        accountIdentifier: "0123456789",
        amount: "100",
        amountIn: "crypto",
        status: "settled",
        updatedAt: new Date().toISOString(),
      },
    ]);
    assert.ok(exported.includes("'=CMD()"));
  });

  it("rejects Paybill rows missing business_number", () => {
    const bad = [
      "name,fiat,institution,account_identifier,amount,channel",
      "Shop,KES,SAFAKEPC,INV-1,50,Paybill",
    ].join("\n");
    assert.throws(() => parsePayrollCsvText(bad), /requires business_number/);
  });
});

describe("Crash-safe batch runner & resume deduplication", () => {
  it("writes 0600 journals and reconciles interrupted `creating` rows without duplicate orders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paycrest-payroll-test-"));
    const csvPath = join(dir, "team.csv");
    writeFileSync(
      csvPath,
      [
        "name,fiat,institution,account_identifier,amount,amount_in,memo",
        "Ada Obi,NGN,GTBINGLA,0123456789,25,crypto,Sprint 1",
      ].join("\n"),
    );

    let createCalls = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const p = url.pathname;
      if (p === "/v2/tokens") {
        return new Response(
          JSON.stringify({
            status: "success",
            data: [{ symbol: "USDC", network: "base", decimals: 6, baseCurrency: "USD", contractAddress: "0x1", networkFee: "0.02" }],
          }),
        );
      }
      if (p === "/v2/currencies") {
        return new Response(
          JSON.stringify({
            status: "success",
            data: [{ code: "NGN", name: "Nigerian Naira", shortName: "Naira", decimals: 2, symbol: "₦", marketBuyRate: "1450", marketSellRate: "1450" }],
          }),
        );
      }
      if (p === "/v2/institutions/NGN") {
        return new Response(
          JSON.stringify({
            status: "success",
            data: [{ code: "GTBINGLA", name: "Guaranty Trust Bank", type: "bank" }],
          }),
        );
      }
      if (p.startsWith("/v2/rates/")) {
        return new Response(
          JSON.stringify({
            status: "success",
            data: { sell: { rate: "1450.50", providerIds: ["YyPrHKaI"] } },
          }),
        );
      }
      if (p === "/v2/verify-account") {
        return new Response(JSON.stringify({ status: "success", data: "ADA OBI" }));
      }
      if (p === "/v2/sender/orders" && init?.method === "POST") {
        createCalls++;
        const payload = JSON.parse(String(init.body)) as { reference: string };
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              id: "ord_12345678",
              status: "initiated",
              reference: payload.reference,
              providerAccount: {
                network: "base",
                receiveAddress: "0xProviderReceive",
                amountToTransfer: "25.02",
                currency: "USDC",
                validUntil: "2026-12-06T18:00:00Z",
              },
            },
          }),
        );
      }
      if (p === "/v2/sender/orders" && init?.method === "GET") {
        const search = url.searchParams.get("search");
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              orders: [
                {
                  id: "ord_recovered_99",
                  status: "settled",
                  reference: search,
                  paymentReference: "NIP-998877",
                },
              ],
            },
          }),
        );
      }
      return new Response(JSON.stringify({ status: "error", message: `Unexpected ${p}` }), { status: 404 });
    };

    const client = new PaycrestV2Client({ apiKey: "pk_test", fetchImpl: fakeFetch });
    const { journalPath, journal } = await runBatch(client, {
      csvPath,
      network: "base",
      token: "USDC",
      refundAddress: "0x1111111111111111111111111111111111111111",
      maxTotal: 100,
      runsDir: join(dir, "runs"),
    });

    assert.equal(createCalls, 1);
    assert.equal(journal.rows[0]!.orderId, "ord_12345678");
    assert.equal(journal.rows[0]!.amountToTransfer, "25.02");
    assert.equal(journal.rows[0]!.resolvedAccountName, "ADA OBI");
    assert.equal(statSync(journalPath).mode & 0o777, 0o600);

    // Simulate a crash mid-POST (`status = "creating"` with no orderId): resume must reconcile via listOrders without POSTing again.
    journal.rows[0]!.status = "creating";
    journal.rows[0]!.orderId = undefined;
    writeJournalAtomic(journalPath, journal);

    const resumed = await resumeBatch(client, journalPath);
    assert.equal(createCalls, 1, "resume must not double-create an order already found remotely");
    assert.equal(resumed.rows[0]!.orderId, "ord_recovered_99");
    assert.equal(resumed.rows[0]!.status, "settled");
    assert.equal(resumed.rows[0]!.paymentReference, "NIP-998877");

    const outCsv = join(dir, "receipts.csv");
    exportBatchReceipts(journalPath, outCsv);
    assert.ok(readFileSync(outCsv, "utf8").includes("NIP-998877"));
  });
});

describe("AI framework adapters (OpenAI, Anthropic, Vercel AI SDK)", () => {
  it("enforces readOnlyOnly policy and dispatches live tool calls", async () => {
    const roOpenAi = toOpenAITools({ readOnlyOnly: true });
    assert.ok(!roOpenAi.some((t) => t.function.name === "paycrest_create_order"));
    assert.ok(!roOpenAi.some((t) => t.function.name === "paycrest_retry_webhook_delivery"));

    const roClaude = toAnthropicTools({ readOnlyOnly: true });
    assert.equal(roClaude.length, roOpenAi.length);

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ status: "success", data: [{ code: "NGN" }] }), { status: 200 });
    const client = new PaycrestV2Client({ fetchImpl: fakeFetch });

    await assert.rejects(
      () => dispatchPaycrestTool(client, "paycrest_create_order", {}, { readOnlyOnly: true }),
      /not enabled/,
    );

    const openAiRes = await executeOpenAIToolCall(
      client,
      { id: "call_1", function: { name: "paycrest_get_currencies", arguments: "{}" } },
      { readOnlyOnly: true },
    );
    assert.equal(openAiRes.role, "tool");
    assert.ok(openAiRes.content.includes("NGN"));

    const claudeRes = await executeAnthropicToolUse(
      client,
      { id: "tu_1", name: "paycrest_get_currencies", input: {} },
      { readOnlyOnly: true },
    );
    assert.equal(claudeRes.type, "tool_result");
    assert.ok(claudeRes.content.includes("NGN"));

    const toolMap = createAgentToolMap(client, { readOnlyOnly: true });
    assert.equal(toolMap["paycrest_create_order"], undefined);
    const out = await toolMap["paycrest_get_currencies"]!.execute({});
    assert.deepEqual(out, [{ code: "NGN" }]);
  });
});
