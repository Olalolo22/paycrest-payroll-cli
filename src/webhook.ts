import { createHmac, timingSafeEqual } from "node:crypto";
import type { V2Order, V2WebhookEvent } from "./types.js";

/**
 * Computes the Paycrest v2 webhook HMAC-SHA256 hex digest over the raw request body.
 */
export function signWebhookPayload(rawBody: string | Buffer, secret: string): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("Webhook secret must be a non-empty string");
  }
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  return createHmac("sha256", secret).update(buf).digest("hex").toLowerCase();
}

/**
 * Constant-time verification of the `X-Paycrest-Signature` HMAC-SHA256 hex header.
 * Strictly requires non-empty strings for both `signature` and `secret`.
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signature: unknown,
  secret: unknown,
): boolean {
  if (typeof secret !== "string" || secret.length === 0) return false;
  if (typeof signature !== "string") return false;
  const sig = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;

  const computed = signWebhookPayload(rawBody, secret);
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(sig, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type WebhookLifecycleState =
  | "in_progress"
  | "completed"
  | "failed"
  | "compliance_hold";

/**
 * Maps Paycrest v2 webhook events (branching on `event` rather than `data.status`,
 * as recommended in docs.paycrest.io so `compliance_hold` and post-expiry `refunded`
 * are never misclassified).
 */
export function classifyWebhookEvent(event: V2WebhookEvent): WebhookLifecycleState {
  const ev = event.event.trim().toLowerCase();
  const dir = event.data?.direction?.toLowerCase();

  if (ev === "payment_order.compliance_hold") return "compliance_hold";
  if (ev === "payment_order.settled") return "completed";
  if (ev === "payment_order.validated") {
    // For off-ramp, validated confirms fiat delivery; on-ramp completes at settled.
    return dir === "onramp" ? "in_progress" : "completed";
  }
  if (ev === "payment_order.refunded" || ev === "payment_order.expired" || ev === "payment_order.cancelled") {
    return "failed";
  }
  return "in_progress";
}

export class WebhookVerificationError extends Error {
  readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD";
  constructor(code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD", message: string) {
    super(message);
    this.name = "WebhookVerificationError";
    this.code = code;
  }
}

/**
 * Verifies `X-Paycrest-Signature` over raw bytes first, then parses and validates
 * the Paycrest v2 webhook envelope (`{ event, data }`).
 */
export function parseWebhookEvent(
  rawBody: string | Buffer,
  signature: unknown,
  secret: unknown,
): V2WebhookEvent & { readonly lifecycle: WebhookLifecycleState } {
  if (!verifyWebhookSignature(rawBody, signature, secret)) {
    throw new WebhookVerificationError("INVALID_SIGNATURE", "Invalid X-Paycrest-Signature header");
  }

  let parsed: unknown;
  try {
    const text = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
    parsed = JSON.parse(text);
  } catch {
    throw new WebhookVerificationError("INVALID_PAYLOAD", "Webhook body is not valid JSON");
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>)["event"] !== "string" ||
    ((parsed as Record<string, unknown>)["event"] as string).trim().length === 0
  ) {
    throw new WebhookVerificationError("INVALID_PAYLOAD", "Webhook payload missing non-empty event string");
  }

  const data = (parsed as Record<string, unknown>)["data"];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new WebhookVerificationError("INVALID_PAYLOAD", "Webhook payload missing data object");
  }

  const event: V2WebhookEvent = {
    event: (parsed as Record<string, string>)["event"]!,
    webhookVersion:
      typeof (parsed as Record<string, unknown>)["webhookVersion"] === "string"
        ? ((parsed as Record<string, unknown>)["webhookVersion"] as string)
        : undefined,
    data: data as V2Order,
  };

  return {
    ...event,
    lifecycle: classifyWebhookEvent(event),
  };
}
