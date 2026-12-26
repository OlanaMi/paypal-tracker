export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_LOOKBACK_DAYS = 45;
export const MAX_MESSAGES_PER_QUERY = 250;
export const MAX_NOTES_LENGTH = 350;
export const MAX_PAYEE_LENGTH = 140;
export const GEMINI_CHUNK_SIZE = 25;
export const AUTO_CATEGORIZED_PREFIX = "auto-categorized:";
export const PAYPAL_NOTES_BASE = "auto-categorized: paypal";
export const MATCH_WINDOW_MIN_DAYS = -2;
export const MATCH_WINDOW_MAX_DAYS = 6;
export const MIN_PLAUSIBLE_DATE = "2020-01-01";

export type TemplateId =
  | "T1_RECEIPT_TO_MERCHANT"
  | "T2_RECEIPT_GENERIC"
  | "T3_P2P_SENT"
  | "T4_ORDER_PLACED"
  | "T5A_PAY_IN_30_ORIGIN"
  | "T5B_DEBITED_SOON"
  | "T6A_RATENZAHLUNG_WELCOME"
  | "T6B_RATENZAHLUNG_REMINDER"
  | "T7_REFUND";

export type DedupeFamily = "instant" | "p2p" | "order_placed" | "pay_in_30" | "ratenzahlung" | "refund";

export type InvariantId = "INV-1" | "INV-2" | "INV-3" | "INV-4" | "INV-5" | "INV-6";

export type ViolationCode =
  | "TX_QUERY_FAILED"
  | "EXISTING_MANUAL_NOTES"
  | "NON_EUR_SKIPPED"
  | "SUBCENT_AMOUNT"
  | "GMAIL_QUERY_FAILED"
  | "GMAIL_MESSAGE_CAP_HIT"
  | "EMAIL_PARSE_FAILED"
  | "FX_DEBIT_NEEDS_REVIEW"
  | "FX_REFUND_NEEDS_REVIEW"
  | "MISSING_PAYPAL_RECEIPT"
  | "AMBIGUOUS_RECEIPT_MATCH"
  | "AI_STATUS_NOT_COMPLETED"
  | "AI_BIJECTION_FAILED"
  | "INVALID_CATEGORY_ID"
  | "LM_LOCK_TIMEOUT"
  | "LM_TOCTOU_STALE"
  | "LM_PUT_FAILED"
  | "LM_RULE_CLOBBERED"
  | "LM_POSTWRITE_MISMATCH";

export interface Violation {
  id: string;
  invariant: InvariantId;
  code: ViolationCode;
  severity: "error" | "warning";
  title: string;
  detail: string;
  txId?: number;
  date?: string;
  amountCents?: number;
  messageId?: string;
  templateId?: TemplateId | "UNKNOWN";
}

export interface LunchMoneyNestedCategory {
  id: number;
  name: string;
  is_group?: boolean;
  is_income?: boolean;
  children?: LunchMoneyNestedCategory[];
}

export interface LeafCategory {
  id: number;
  name: string;
  group: string | null;
  is_income: boolean;
}

export interface PlaidMetadata {
  payment_meta?: {
    payment_processor?: string | null;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface LunchMoneyTransaction {
  id: number;
  date: string;
  amount: string;
  currency: string;
  payee: string;
  original_name?: string | null;
  notes?: string | null;
  category_id?: number | null;
  status: "reviewed" | "unreviewed" | "deleted_pending" | string;
  is_pending?: boolean;
  is_group_parent?: boolean;
  group_parent_id?: number | null;
  is_split_parent?: boolean;
  split_parent_id?: number | null;
  recurring_id?: number | null;
  updated_at?: string | null;
  plaid_metadata?: PlaidMetadata | null;
}

export interface LunchMoneyTransactionsPage {
  transactions: LunchMoneyTransaction[];
  has_more?: boolean;
}

export interface EligibleTx {
  tx: LunchMoneyTransaction;
  amountCents: number;
  tier0Merchant: string | null;
  isMaskedDescriptor: boolean;
}

export interface SkippedTx {
  txId: number;
  date: string;
  amount: string;
  reason: string;
}

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMimePart {
  mimeType?: string;
  headers?: GmailHeader[];
  body?: {
    data?: string;
    size?: number;
  };
  parts?: GmailMimePart[];
}

export interface GmailMessageResource {
  id: string;
  threadId?: string;
  internalDate?: string;
  payload?: GmailMimePart;
}

export interface DecodedEmail {
  messageId: string;
  subject: string;
  from: string;
  dateHeader: string;
  internalDateIso: string | null;
  plainText: string;
  htmlText: string;
}

export interface ParsedPayPalEntry {
  entryId: string;
  messageId: string;
  templateId: TemplateId;
  family: DedupeFamily;
  merchant: string;
  normalizedMerchant: string;
  amountCents: number;
  effectiveDate: string;
  details: string;
  isRefund: boolean;
  hasRichDetails: boolean;
  sourcePriority: number;
}

export interface MatchedCharge {
  eligible: EligibleTx;
  matchTier: "tier0_bank" | "tier0_enriched" | "tier1_email";
  merchant: string;
  details: string;
  matchedEntryId: string | null;
  templateId: TemplateId | null;
  notes: string;
  payee: string;
}

export interface PlannedUpdate {
  txId: number;
  date: string;
  amountCents: number;
  amountEur: string;
  originalPayee: string;
  expectedUpdatedAt: string | null;
  payee: string;
  categoryId: number;
  categoryLabel: string;
  notes: string;
  matchTier: MatchedCharge["matchTier"];
  templateId: TemplateId | null;
}

export interface AppSettings {
  lmToken: string;
  geminiApiKey: string;
  geminiModel: string;
  lookbackDays: number;
  categoryHints: string;
}

export interface PublicSettings {
  hasLmToken: boolean;
  lmTokenHint: string;
  hasGeminiApiKey: boolean;
  geminiApiKeyHint: string;
  geminiModel: string;
  lookbackDays: number;
  categoryHints: string;
}

export interface DebugLog {
  timestamp: string;
  phase: "scan_preview" | "apply_plan";
  lookbackDays: number;
  gmailQueries: Array<{ label: string; query: string; count: number; capped: boolean }>;
  uniqueMessageCount: number;
  ignoredEmailCount: number;
  parsedEntryCount: number;
  dedupedEntryCount: number;
  candidateTxCount: number;
  candidateTxs: Array<{
    id: number;
    date: string;
    amount: string;
    currency: string;
    status: string;
    original_name: string;
    tier0Merchant: string | null;
    isMaskedDescriptor: boolean;
  }>;
  parsedEntries: Array<{
    templateId: TemplateId;
    family: DedupeFamily;
    effectiveDate: string;
    amountCents: number;
    merchant: string;
  }>;
  matchedCount: number;
  violationCount: number;
  skippedCount: number;
  violations: Violation[];
  skipped: SkippedTx[];
}

export interface ScanPreviewResult {
  summary: string;
  plannedUpdates: PlannedUpdate[];
  violations: Violation[];
  skipped: SkippedTx[];
  debugLog: DebugLog;
}

export interface ApplyTxOutcome {
  txId: number;
  payee: string;
  categoryLabel: string;
  ok: boolean;
  violation?: Violation;
}

export interface ApplyPlanResult {
  summary: string;
  appliedCount: number;
  failedCount: number;
  outcomes: ApplyTxOutcome[];
  violations: Violation[];
}

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  bodyText: string;
}

export interface HttpClient {
  fetch(req: HttpRequest): HttpResponse;
}

export interface GmailClient {
  listMessageIds(query: string, maxResults: number): { ids: string[]; capped: boolean };
  getMessages(ids: string[]): GmailMessageResource[];
}

export interface LockAdapter {
  tryLock(timeoutMs: number): boolean;
  releaseLock(): void;
}

export interface PipelineDeps {
  http: HttpClient;
  gmail: GmailClient;
  lock: LockAdapter;
  now?: () => Date;
  settings: AppSettings;
}
