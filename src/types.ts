export interface V2Token {
  readonly symbol: string;
  readonly contractAddress: string;
  readonly decimals: number;
  readonly baseCurrency: string;
  readonly network: string;
  readonly networkFee: string;
}

export interface V2Currency {
  readonly code: string;
  readonly name: string;
  readonly shortName: string;
  readonly decimals: number;
  readonly symbol: string;
  readonly marketBuyRate: string;
  readonly marketSellRate: string;
}

export interface V2Institution {
  readonly name: string;
  readonly code: string;
  readonly type: string;
  readonly available?: boolean;
}

export interface V2RateSide {
  readonly rate: string;
  readonly providerIds: readonly string[];
  readonly orderType?: string;
  readonly refundTimeoutMinutes?: number;
}

export interface V2RateQuote {
  readonly buy?: V2RateSide;
  readonly sell?: V2RateSide;
}

export interface V2RecipientMetadata {
  readonly channel?: "Mobile" | "Till" | "Paybill";
  readonly businessNumber?: string;
}

export interface V2FiatRecipient {
  readonly institution: string;
  readonly accountIdentifier: string;
  readonly accountName: string;
  readonly memo?: string;
  readonly metadata?: V2RecipientMetadata;
}

export interface V2OfframpOrderPayload {
  readonly amount: string;
  readonly amountIn?: "crypto" | "fiat";
  readonly rate?: string;
  readonly senderFee?: string;
  readonly senderFeePercent?: string;
  readonly senderFeeAddress?: string;
  readonly transactionFeePayer?: "sender" | "customer";
  readonly reference?: string;
  readonly source: {
    readonly type: "crypto";
    readonly currency: string;
    readonly network: string;
    readonly refundAddress?: string;
  };
  readonly destination: {
    readonly type: "fiat";
    readonly currency: string;
    readonly providerIds?: readonly string[];
    readonly recipient: V2FiatRecipient;
  };
}

export interface V2OnrampOrderPayload {
  readonly amount: string;
  readonly amountIn?: "crypto" | "fiat";
  readonly rate?: string;
  readonly senderFee?: string;
  readonly senderFeePercent?: string;
  readonly senderFeeAddress?: string;
  readonly transactionFeePayer?: "sender" | "customer";
  readonly reference?: string;
  readonly source: {
    readonly type: "fiat";
    readonly currency: string;
    readonly refundAccount: Omit<V2FiatRecipient, "memo">;
    readonly kyc: Record<string, unknown>;
  };
  readonly destination: {
    readonly type: "crypto";
    readonly currency: string;
    readonly providerIds?: readonly string[];
    readonly recipient: {
      readonly address: string;
      readonly network: string;
    };
  };
}

export type V2CreateOrderPayload = V2OfframpOrderPayload | V2OnrampOrderPayload;

export interface V2ProviderAccount {
  readonly network?: string;
  readonly receiveAddress?: string;
  readonly institution?: string;
  readonly accountIdentifier?: string;
  readonly accountName?: string;
  readonly amountToTransfer?: string;
  readonly currency?: string;
  readonly memo?: string;
  readonly validUntil?: string;
}

export type V2OrderStatus =
  | "initiated"
  | "deposited"
  | "pending"
  | "fulfilling"
  | "fulfilled"
  | "validated"
  | "settling"
  | "settled"
  | "cancelled"
  | "refunding"
  | "refunded"
  | "expired"
  | (string & {});

export interface V2Order {
  readonly id: string;
  readonly status: V2OrderStatus;
  readonly direction?: "offramp" | "onramp";
  readonly amount?: string;
  readonly rate?: string;
  readonly senderFee?: string;
  readonly transactionFee?: string;
  readonly reference?: string;
  readonly paymentReference?: string | null;
  readonly txHash?: string | null;
  readonly providerId?: string | null;
  readonly providerAccount?: V2ProviderAccount;
  readonly source?: Record<string, unknown>;
  readonly destination?: Record<string, unknown>;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface V2WebhookEvent {
  readonly event: string;
  readonly webhookVersion?: string;
  readonly data: V2Order;
}

export interface V2WebhookDelivery {
  readonly id: string;
  readonly status: string;
  readonly event?: string;
  readonly orderId?: string;
  readonly trigger?: string;
  readonly responseStatus?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly [key: string]: unknown;
}

export interface PayrollCsvRow {
  readonly rowNumber: number;
  readonly name: string;
  readonly fiat: string;
  readonly institution: string;
  readonly accountIdentifier: string;
  readonly amount: string;
  readonly amountIn: "crypto" | "fiat";
  readonly memo?: string;
  readonly channel?: "Mobile" | "Till" | "Paybill";
  readonly businessNumber?: string;
}

export type BatchRowStatus =
  | "pending"
  | "creating"
  | "awaiting_funding"
  | "validated"
  | "settled"
  | "refunded"
  | "expired"
  | "compliance_hold"
  | "failed";

export interface BatchRunRow {
  readonly rowNumber: number;
  readonly reference: string;
  readonly name: string;
  readonly resolvedAccountName?: string;
  readonly fiat: string;
  readonly institution: string;
  readonly accountIdentifier: string;
  readonly amount: string;
  readonly amountIn: "crypto" | "fiat";
  readonly memo?: string;
  readonly channel?: "Mobile" | "Till" | "Paybill";
  readonly businessNumber?: string;
  readonly quotedRate?: string;
  readonly providerIds?: readonly string[];
  status: BatchRowStatus;
  orderId?: string;
  receiveAddress?: string;
  amountToTransfer?: string;
  transferCurrency?: string;
  transferNetwork?: string;
  transferMemo?: string;
  validUntil?: string;
  paymentReference?: string | null;
  txHash?: string | null;
  lastError?: string;
  updatedAt: string;
}

export interface BatchRunJournal {
  readonly version: 1;
  readonly runId: string;
  readonly createdAt: string;
  updatedAt: string;
  readonly network: string;
  readonly token: string;
  readonly refundAddress?: string;
  readonly maxTotal?: string;
  readonly csvPath: string;
  readonly rows: BatchRunRow[];
}
