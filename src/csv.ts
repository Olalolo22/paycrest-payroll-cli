import { readFileSync } from "node:fs";
import type { BatchRunRow, PayrollCsvRow } from "./types.js";

const SUPPORTED_CHANNELS = new Set(["Mobile", "Till", "Paybill"]);
const AMOUNT_RE = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,8})?$/;

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Parses an African-fiat off-ramp payroll CSV (auto-detecting `,`, `;`, or `\t`).
 *
 * Expected columns (header row required):
 *   name,fiat,institution,account_identifier,amount[,amount_in][,memo][,channel][,business_number]
 */
export function parsePayrollCsvText(content: string): PayrollCsvRow[] {
  const rawLines = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (rawLines.length < 2) {
    throw new Error("CSV must include a header row and at least one payout row");
  }

  const headerLine = rawLines[0]!;
  const delimiter = headerLine.includes("\t")
    ? "\t"
    : headerLine.includes(";")
      ? ";"
      : ",";

  const headers = splitCsvLine(headerLine, delimiter).map((h) =>
    h.toLowerCase().replace(/[\s-]+/g, "_"),
  );

  const col = (aliases: readonly string[]): number => {
    for (const a of aliases) {
      const idx = headers.indexOf(a);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const nameIdx = col(["name", "account_name", "recipient", "recipient_name"]);
  const fiatIdx = col(["fiat", "currency", "fiat_currency"]);
  const instIdx = col(["institution", "bank", "bank_code", "institution_code"]);
  const acctIdx = col(["account_identifier", "account", "account_number", "phone", "msisdn"]);
  const amtIdx = col(["amount", "payout_amount"]);
  const amtInIdx = col(["amount_in", "amountin", "denomination"]);
  const memoIdx = col(["memo", "note", "narration"]);
  const channelIdx = col(["channel", "kes_channel"]);
  const bizIdx = col(["business_number", "paybill", "businessnumber"]);

  if (nameIdx === -1 || fiatIdx === -1 || instIdx === -1 || acctIdx === -1 || amtIdx === -1) {
    throw new Error(
      "CSV header must include: name, fiat, institution, account_identifier, amount",
    );
  }

  const rows: PayrollCsvRow[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    const fields = splitCsvLine(rawLines[i]!, delimiter);
    const rowNumber = i;
    const name = fields[nameIdx] ?? "";
    const fiat = (fields[fiatIdx] ?? "").toUpperCase();
    const institution = (fields[instIdx] ?? "").toUpperCase();
    const accountIdentifier = fields[acctIdx] ?? "";
    const amount = fields[amtIdx] ?? "";
    const amountInRaw = (amtInIdx !== -1 ? fields[amtInIdx] : "") || "crypto";
    const memo = memoIdx !== -1 ? fields[memoIdx] || undefined : undefined;
    const channelRaw = channelIdx !== -1 ? fields[channelIdx] || undefined : undefined;
    const businessNumber = bizIdx !== -1 ? fields[bizIdx] || undefined : undefined;

    if (!name) throw new Error(`Row ${rowNumber}: missing recipient name`);
    if (!/^[A-Z]{3}$/.test(fiat)) {
      throw new Error(`Row ${rowNumber}: invalid 3-letter fiat code "${fiat}"`);
    }
    if (!/^[A-Z0-9_-]{3,20}$/.test(institution)) {
      throw new Error(`Row ${rowNumber}: invalid institution code "${institution}"`);
    }
    if (!accountIdentifier) {
      throw new Error(`Row ${rowNumber}: missing account_identifier`);
    }
    if (!AMOUNT_RE.test(amount) || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
      throw new Error(`Row ${rowNumber}: invalid positive decimal amount "${amount}"`);
    }
    const amountIn = amountInRaw.toLowerCase();
    if (amountIn !== "crypto" && amountIn !== "fiat") {
      throw new Error(`Row ${rowNumber}: amount_in must be "crypto" or "fiat" (got "${amountInRaw}")`);
    }

    let channel: "Mobile" | "Till" | "Paybill" | undefined;
    if (channelRaw) {
      if (!SUPPORTED_CHANNELS.has(channelRaw)) {
        throw new Error(
          `Row ${rowNumber}: channel must be Mobile, Till, or Paybill (got "${channelRaw}")`,
        );
      }
      channel = channelRaw as "Mobile" | "Till" | "Paybill";
    }
    if (channel === "Paybill" && !businessNumber) {
      throw new Error(`Row ${rowNumber}: Paybill channel requires business_number`);
    }

    rows.push({
      rowNumber,
      name,
      fiat,
      institution,
      accountIdentifier,
      amount,
      amountIn,
      memo,
      channel,
      businessNumber,
    });
  }

  if (rows.length > 500) {
    throw new Error(`CSV contains ${rows.length} rows (safety cap: 500 rows per run)`);
  }
  return rows;
}

export function parsePayrollCsvFile(csvPath: string): PayrollCsvRow[] {
  return parsePayrollCsvText(readFileSync(csvPath, "utf8"));
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * and RFC-4180 quotes CSV cells.
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function formatReceiptsCsv(rows: readonly BatchRunRow[]): string {
  const headers = [
    "row",
    "reference",
    "name",
    "resolved_account_name",
    "fiat",
    "institution",
    "account_identifier",
    "amount",
    "amount_in",
    "quoted_rate",
    "status",
    "order_id",
    "receive_address",
    "amount_to_transfer",
    "transfer_currency",
    "valid_until",
    "payment_reference",
    "tx_hash",
    "last_error",
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.rowNumber,
        r.reference,
        r.name,
        r.resolvedAccountName ?? "",
        r.fiat,
        r.institution,
        r.accountIdentifier,
        r.amount,
        r.amountIn,
        r.quotedRate ?? "",
        r.status,
        r.orderId ?? "",
        r.receiveAddress ?? "",
        r.amountToTransfer ?? "",
        r.transferCurrency ?? "",
        r.validUntil ?? "",
        r.paymentReference ?? "",
        r.txHash ?? "",
        r.lastError ?? "",
      ]
        .map(sanitizeCsvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
