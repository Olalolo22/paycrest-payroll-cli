import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PaycrestV2Client } from "./client.js";
import { formatReceiptsCsv, parsePayrollCsvFile } from "./csv.js";
import type {
  BatchRowStatus,
  BatchRunJournal,
  BatchRunRow,
  PayrollCsvRow,
  V2OfframpOrderPayload,
  V2Order,
} from "./types.js";

export interface BatchPlanOptions {
  readonly csvPath: string;
  readonly network: string;
  readonly token: string;
  readonly refundAddress?: string;
  readonly maxTotal?: number;
  readonly offline?: boolean;
  readonly verifyAccounts?: boolean;
}

export interface BatchPlanItem {
  readonly row: PayrollCsvRow;
  readonly institutionValid: boolean | null;
  readonly institutionName?: string;
  readonly resolvedAccountName?: string;
  readonly sellRate?: string;
  readonly providerIds?: readonly string[];
  readonly estimatedCryptoAmount?: number;
  readonly warnings: string[];
}

export interface BatchPlanResult {
  readonly csvPath: string;
  readonly network: string;
  readonly token: string;
  readonly totalRows: number;
  readonly estimatedTotalCrypto: number | null;
  readonly exceedsMaxTotal: boolean;
  readonly maxTotal?: number;
  readonly items: readonly BatchPlanItem[];
  readonly errors: readonly string[];
}

/** Atomically writes a `0600` JSON journal file using a temp sibling + rename. */
export function writeJournalAtomic(journalPath: string, journal: BatchRunJournal): void {
  const abs = resolve(journalPath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  journal.updatedAt = new Date().toISOString();
  writeFileSync(tmp, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, abs);
  chmodSync(abs, 0o600);
}

export function readJournal(journalPath: string): BatchRunJournal {
  const parsed = JSON.parse(readFileSync(resolve(journalPath), "utf8")) as BatchRunJournal;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.rows)) {
    throw new Error(`Invalid Paycrest batch journal: "${journalPath}"`);
  }
  return parsed;
}

function mapOrderStatusToBatchStatus(status: string): BatchRowStatus {
  const s = status.toLowerCase();
  if (s === "settled") return "settled";
  if (s === "validated") return "validated";
  if (s === "refunded") return "refunded";
  if (s === "expired" || s === "cancelled") return "expired";
  if (s === "compliance_hold") return "compliance_hold";
  return "awaiting_funding";
}

function applyOrderToRow(row: BatchRunRow, order: V2Order): void {
  row.orderId = order.id;
  row.status = mapOrderStatusToBatchStatus(order.status);
  row.receiveAddress = order.providerAccount?.receiveAddress ?? row.receiveAddress;
  row.amountToTransfer = order.providerAccount?.amountToTransfer ?? row.amountToTransfer;
  row.transferCurrency = order.providerAccount?.currency ?? row.transferCurrency;
  row.transferNetwork = order.providerAccount?.network ?? row.transferNetwork;
  row.transferMemo = order.providerAccount?.memo ?? row.transferMemo;
  row.validUntil = order.providerAccount?.validUntil ?? row.validUntil;
  row.paymentReference = order.paymentReference ?? row.paymentReference;
  row.txHash = order.txHash ?? row.txHash;
  row.lastError = undefined;
  row.updatedAt = new Date().toISOString();
}

export async function planBatch(
  client: PaycrestV2Client,
  opts: BatchPlanOptions,
): Promise<BatchPlanResult> {
  const rows = parsePayrollCsvFile(opts.csvPath);
  const network = opts.network.trim().toLowerCase();
  const token = opts.token.trim().toUpperCase();
  const errors: string[] = [];
  const items: BatchPlanItem[] = [];

  if (opts.offline) {
    let cryptoSum = 0;
    let allCrypto = true;
    for (const row of rows) {
      if (row.amountIn === "crypto") {
        cryptoSum += Number(row.amount);
      } else {
        allCrypto = false;
      }
      items.push({
        row,
        institutionValid: null,
        estimatedCryptoAmount: row.amountIn === "crypto" ? Number(row.amount) : undefined,
        warnings: ["Offline mode: skipped live institution, rate, and account-name checks."],
      });
    }
    const estimatedTotalCrypto = allCrypto ? cryptoSum : null;
    const exceedsMaxTotal =
      opts.maxTotal !== undefined &&
      estimatedTotalCrypto !== null &&
      estimatedTotalCrypto > opts.maxTotal;
    if (exceedsMaxTotal) {
      errors.push(
        `Estimated crypto total (${estimatedTotalCrypto}) exceeds --max-total (${opts.maxTotal})`,
      );
    }
    return {
      csvPath: opts.csvPath,
      network,
      token,
      totalRows: rows.length,
      estimatedTotalCrypto,
      exceedsMaxTotal,
      maxTotal: opts.maxTotal,
      items,
      errors,
    };
  }

  // Fetch live token list and currencies once.
  const [tokens, currencies] = await Promise.all([client.getTokens(), client.getCurrencies()]);
  const tokenInfo = tokens.find(
    (t) => t.network.toLowerCase() === network && t.symbol.toUpperCase() === token,
  );
  if (!tokenInfo) {
    errors.push(`Token ${token} on network "${network}" is not listed on Paycrest /v2/tokens`);
  }

  // Fetch institutions per unique fiat currency once.
  const uniqueFiats = [...new Set(rows.map((r) => r.fiat))];
  const instMap = new Map<string, Map<string, string>>();
  await Promise.all(
    uniqueFiats.map(async (fiat) => {
      try {
        const list = await client.getInstitutions(fiat);
        const byCode = new Map<string, string>();
        for (const inst of list) {
          byCode.set(inst.code.toUpperCase(), inst.name);
        }
        instMap.set(fiat, byCode);
      } catch (err) {
        errors.push(
          `Failed to load Paycrest institutions for ${fiat}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  let totalCrypto = 0;
  let totalKnown = true;

  for (const row of rows) {
    const warnings: string[] = [];
    const byCode = instMap.get(row.fiat);
    const institutionName = byCode?.get(row.institution);
    const institutionValid = byCode ? institutionName !== undefined : null;
    if (institutionValid === false) {
      errors.push(`Row ${row.rowNumber}: unknown ${row.fiat} institution code "${row.institution}"`);
    }

    // Quote amount in token units (handle CNGN/non-USD base currency cleanly for fiat-denominated rows).
    let quoteNotional = row.amount;
    if (row.amountIn === "fiat") {
      const fiatInfo = currencies.find((c) => c.code.toUpperCase() === row.fiat);
      const base = (tokenInfo?.baseCurrency ?? "USD").toUpperCase();
      if (base === row.fiat) {
        quoteNotional = row.amount;
      } else if (base === "USD" && fiatInfo && Number(fiatInfo.marketSellRate) > 0) {
        quoteNotional = Math.max(0.5, Number(row.amount) / Number(fiatInfo.marketSellRate)).toFixed(2);
      } else {
        quoteNotional = "10";
      }
    }

    let sellRate: string | undefined;
    let providerIds: readonly string[] | undefined;
    try {
      const rateResp = await client.getRates({
        network,
        token,
        amount: quoteNotional,
        fiat: row.fiat,
        side: "sell",
      });
      sellRate = rateResp.sell?.rate;
      providerIds = rateResp.sell?.providerIds;
    } catch (err) {
      warnings.push(
        `Could not prefetch live rate: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let resolvedAccountName: string | undefined;
    if (opts.verifyAccounts) {
      try {
        const verified = await client.verifyAccount({
          institution: row.institution,
          accountIdentifier: row.accountIdentifier,
          metadata: row.channel
            ? { channel: row.channel, businessNumber: row.businessNumber }
            : undefined,
        });
        if (verified && verified !== "OK") {
          resolvedAccountName = verified;
        }
      } catch (err) {
        errors.push(
          `Row ${row.rowNumber}: account verification failed (${row.institution}/${row.accountIdentifier}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let estimatedCryptoAmount: number | undefined;
    if (row.amountIn === "crypto") {
      estimatedCryptoAmount = Number(row.amount);
      totalCrypto += estimatedCryptoAmount;
    } else if (sellRate && Number(sellRate) > 0) {
      estimatedCryptoAmount = Number(row.amount) / Number(sellRate);
      totalCrypto += estimatedCryptoAmount;
    } else {
      totalKnown = false;
    }

    items.push({
      row,
      institutionValid,
      institutionName,
      resolvedAccountName,
      sellRate,
      providerIds,
      estimatedCryptoAmount,
      warnings,
    });
  }

  const estimatedTotalCrypto = totalKnown ? Number(totalCrypto.toFixed(6)) : null;
  const exceedsMaxTotal =
    opts.maxTotal !== undefined &&
    estimatedTotalCrypto !== null &&
    estimatedTotalCrypto > opts.maxTotal;
  if (exceedsMaxTotal) {
    errors.push(
      `Estimated crypto total (${estimatedTotalCrypto} ${token}) exceeds --max-total (${opts.maxTotal} ${token})`,
    );
  }

  return {
    csvPath: opts.csvPath,
    network,
    token,
    totalRows: rows.length,
    estimatedTotalCrypto,
    exceedsMaxTotal,
    maxTotal: opts.maxTotal,
    items,
    errors,
  };
}

export async function runBatch(
  client: PaycrestV2Client,
  opts: BatchPlanOptions & {
    readonly runsDir?: string;
    readonly lockRate?: boolean;
    readonly senderFeePercent?: string;
    readonly senderFeeAddress?: string;
  },
): Promise<{ readonly journalPath: string; readonly journal: BatchRunJournal }> {
  const plan = await planBatch(client, { ...opts, offline: false, verifyAccounts: true });
  if (plan.errors.length > 0) {
    throw new Error(`Batch pre-flight failed:\n- ${plan.errors.join("\n- ")}`);
  }

  const runId = `paycrest-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const now = new Date().toISOString();
  const journalPath = join(resolve(opts.runsDir ?? "runs"), `${runId}.run.json`);

  const journal: BatchRunJournal = {
    version: 1,
    runId,
    createdAt: now,
    updatedAt: now,
    network: plan.network,
    token: plan.token,
    refundAddress: opts.refundAddress,
    maxTotal: opts.maxTotal !== undefined ? String(opts.maxTotal) : undefined,
    csvPath: opts.csvPath,
    rows: plan.items.map((item) => ({
      rowNumber: item.row.rowNumber,
      reference: `${runId}-r${item.row.rowNumber}`,
      name: item.row.name,
      resolvedAccountName: item.resolvedAccountName,
      fiat: item.row.fiat,
      institution: item.row.institution,
      accountIdentifier: item.row.accountIdentifier,
      amount: item.row.amount,
      amountIn: item.row.amountIn,
      memo: item.row.memo,
      channel: item.row.channel,
      businessNumber: item.row.businessNumber,
      quotedRate: item.sellRate,
      providerIds: item.providerIds,
      status: "pending",
      updatedAt: now,
    })),
  };

  writeJournalAtomic(journalPath, journal);
  await executePendingRows(client, journalPath, journal, {
    lockRate: opts.lockRate,
    senderFeePercent: opts.senderFeePercent,
    senderFeeAddress: opts.senderFeeAddress,
    retryFailed: false,
  });

  return { journalPath, journal };
}

async function executePendingRows(
  client: PaycrestV2Client,
  journalPath: string,
  journal: BatchRunJournal,
  opts: {
    readonly lockRate?: boolean;
    readonly senderFeePercent?: string;
    readonly senderFeeAddress?: string;
    readonly retryFailed: boolean;
  },
): Promise<void> {
  for (const row of journal.rows) {
    // Reconcile any row that crashed mid-request before ever risking a duplicate order.
    if (row.status === "creating") {
      const existing = await client.listOrders({ search: row.reference, pageSize: 10 });
      const found = existing.orders?.find((o) => o.reference === row.reference);
      if (found) {
        applyOrderToRow(row, found);
        writeJournalAtomic(journalPath, journal);
        continue;
      }
      // Confirmed absent remotely; safe to proceed.
      row.status = "pending";
    }

    if (row.status === "failed" && opts.retryFailed) {
      row.status = "pending";
      row.lastError = undefined;
    }

    if (row.status !== "pending") continue;

    // Persist `creating` BEFORE the POST so crash recovery never double-creates blindly.
    row.status = "creating";
    row.updatedAt = new Date().toISOString();
    writeJournalAtomic(journalPath, journal);

    const payload: V2OfframpOrderPayload = {
      amount: row.amount,
      amountIn: row.amountIn,
      rate: opts.lockRate && row.quotedRate ? row.quotedRate : undefined,
      senderFeePercent: opts.senderFeePercent,
      senderFeeAddress: opts.senderFeeAddress,
      reference: row.reference,
      source: {
        type: "crypto",
        currency: journal.token,
        network: journal.network,
        refundAddress: journal.refundAddress,
      },
      destination: {
        type: "fiat",
        currency: row.fiat,
        providerIds: row.providerIds && row.providerIds.length > 0 ? row.providerIds.slice(0, 3) : undefined,
        recipient: {
          institution: row.institution,
          accountIdentifier: row.accountIdentifier,
          accountName: row.resolvedAccountName ?? row.name,
          memo: row.memo,
          metadata: row.channel
            ? { channel: row.channel, businessNumber: row.businessNumber }
            : undefined,
        },
      },
    };

    try {
      const order = await client.createOrder(payload);
      applyOrderToRow(row, order);
    } catch (err) {
      row.status = "failed";
      row.lastError = err instanceof Error ? err.message : String(err);
      row.updatedAt = new Date().toISOString();
    }
    writeJournalAtomic(journalPath, journal);
  }
}

export async function resumeBatch(
  client: PaycrestV2Client,
  journalPath: string,
  opts: { readonly retryFailed?: boolean; readonly lockRate?: boolean } = {},
): Promise<BatchRunJournal> {
  const journal = readJournal(journalPath);

  // Refresh any existing open orders first.
  for (const row of journal.rows) {
    if (row.orderId && (row.status === "awaiting_funding" || row.status === "validated")) {
      const order = await client.getOrder(row.orderId);
      applyOrderToRow(row, order);
    }
  }
  writeJournalAtomic(journalPath, journal);

  await executePendingRows(client, journalPath, journal, {
    retryFailed: opts.retryFailed ?? false,
    lockRate: opts.lockRate,
  });
  return journal;
}

export async function syncBatchStatuses(
  client: PaycrestV2Client,
  journalPath: string,
): Promise<BatchRunJournal> {
  const journal = readJournal(journalPath);
  for (const row of journal.rows) {
    if (
      row.orderId &&
      row.status !== "settled" &&
      row.status !== "refunded" &&
      row.status !== "expired"
    ) {
      const order = await client.getOrder(row.orderId);
      applyOrderToRow(row, order);
    }
  }
  writeJournalAtomic(journalPath, journal);
  return journal;
}

export function exportBatchReceipts(journalPath: string, outCsvPath?: string): string {
  const journal = readJournal(journalPath);
  const csv = formatReceiptsCsv(journal.rows);
  if (outCsvPath) {
    const abs = resolve(outCsvPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, csv, { mode: 0o600 });
  }
  return csv;
}
