import { addDaysIso, formatLocalDateIso, parseApiAmountToCents } from "./money.ts";
import {
  AUTO_CATEGORIZED_PREFIX,
  MAX_NOTES_LENGTH,
  MAX_PAYEE_LENGTH,
  PAYPAL_NOTES_BASE,
  type EligibleTx,
  type HttpClient,
  type LeafCategory,
  type LunchMoneyNestedCategory,
  type LunchMoneyTransaction,
  type LunchMoneyTransactionsPage,
  type PlannedUpdate,
  type SkippedTx,
  type Violation,
} from "./types.ts";

export const LM_BASE_URL = "https://api.lunchmoney.dev/v2";

const PAYPAL_NAME_RE = /\bpaypal\b/i;
const MASKED_MERCHANT_RE = /^PayPal\s*\(Europe\)/i;

export function extractTier0Merchant(originalName: string | null | undefined): {
  tier0Merchant: string | null;
  isMaskedDescriptor: boolean;
} {
  if (!originalName) {
    return { tier0Merchant: null, isMaskedDescriptor: true };
  }
  const m = originalName.match(/Ihr Einkauf bei\s*(.*?)(?:\s*-\s*IBAN\b|$)/i);
  if (m) {
    const candidate = (m[1] ?? "").replace(/\s+/g, " ").trim();
    if (
      !candidate ||
      candidate.startsWith("-") ||
      /^IBAN\b/i.test(candidate) ||
      MASKED_MERCHANT_RE.test(candidate)
    ) {
      return { tier0Merchant: null, isMaskedDescriptor: true };
    }
    return { tier0Merchant: candidate, isMaskedDescriptor: false };
  }

  // Plaid-normalized PayPal charge without SEPA "Ihr Einkauf bei" wrapper (e.g. "Lufthansa")
  const trimmed = originalName.replace(/\s+/g, " ").trim();
  if (trimmed && !PAYPAL_NAME_RE.test(trimmed)) {
    return { tier0Merchant: trimmed, isMaskedDescriptor: false };
  }
  return { tier0Merchant: null, isMaskedDescriptor: true };
}

export function isPayPalCandidate(tx: LunchMoneyTransaction): boolean {
  if (PAYPAL_NAME_RE.test(tx.payee ?? "")) return true;
  if (PAYPAL_NAME_RE.test(tx.original_name ?? "")) return true;
  const processor = tx.plaid_metadata?.payment_meta?.payment_processor;
  if (typeof processor === "string" && PAYPAL_NAME_RE.test(processor)) return true;
  return false;
}

export function formatPayee(merchant: string): string {
  const cleaned = merchant.replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_PAYEE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_PAYEE_LENGTH - 1).trimEnd()}…`;
}

export function formatNotes(details: string): string {
  const cleaned = details.replace(/\s+/g, " ").trim();
  const raw = cleaned ? `${PAYPAL_NOTES_BASE} - ${cleaned}` : PAYPAL_NOTES_BASE;
  if (raw.length <= MAX_NOTES_LENGTH) return raw;
  return `${raw.slice(0, MAX_NOTES_LENGTH - 1).trimEnd()}…`;
}

export function normalizeCompareText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

export function flattenExpenseLeafCategories(
  nodes: LunchMoneyNestedCategory[],
  parentGroup: string | null = null,
): LeafCategory[] {
  const out: LeafCategory[] = [];
  for (const node of nodes) {
    if (node.is_group) {
      if (node.children && node.children.length > 0) {
        out.push(...flattenExpenseLeafCategories(node.children, node.name));
      }
      continue;
    }
    if (node.is_income) continue;
    out.push({
      id: node.id,
      name: node.name,
      group: parentGroup,
      is_income: false,
    });
  }
  return out;
}

export function filterEligiblePayPalTxs(transactions: LunchMoneyTransaction[]): {
  eligible: EligibleTx[];
  skipped: SkippedTx[];
  violations: Violation[];
} {
  const eligible: EligibleTx[] = [];
  const skipped: SkippedTx[] = [];
  const violations: Violation[] = [];

  for (const tx of transactions) {
    if (!isPayPalCandidate(tx)) continue;

    if (tx.status !== "unreviewed") {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: `status=${tx.status}` });
      continue;
    }
    if (tx.is_pending) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "pending" });
      continue;
    }
    if (tx.is_group_parent || tx.group_parent_id != null) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "group_tx" });
      continue;
    }
    if (tx.is_split_parent || tx.split_parent_id != null) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "split_tx" });
      continue;
    }
    if (tx.recurring_id != null) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "recurring_tx" });
      continue;
    }

    const existingNotes = (tx.notes ?? "").trim();
    if (existingNotes.startsWith(AUTO_CATEGORIZED_PREFIX)) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "already_auto_categorized" });
      continue;
    }
    if (existingNotes.length > 0) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "existing_manual_notes" });
      violations.push({
        id: `EXISTING_MANUAL_NOTES:${tx.id}`,
        invariant: "INV-1",
        code: "EXISTING_MANUAL_NOTES",
        severity: "warning",
        title: `Skipped tx ${tx.id} with existing manual notes`,
        detail: `${tx.date} | ${tx.amount} ${tx.currency.toUpperCase()} already has manual notes; left unreviewed to avoid overwriting.`,
        txId: tx.id,
        date: tx.date,
      });
      continue;
    }

    if ((tx.currency ?? "").toLowerCase() !== "eur") {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: `non_eur:${tx.currency}` });
      violations.push({
        id: `NON_EUR_SKIPPED:${tx.id}`,
        invariant: "INV-1",
        code: "NON_EUR_SKIPPED",
        severity: "warning",
        title: `Skipped non-EUR PayPal tx ${tx.id}`,
        detail: `${tx.date} | ${tx.amount} ${tx.currency} is not EUR; v1 supports EUR bank accounts only.`,
        txId: tx.id,
        date: tx.date,
      });
      continue;
    }

    let amountCents: number;
    try {
      amountCents = parseApiAmountToCents(tx.amount);
    } catch (err) {
      skipped.push({ txId: tx.id, date: tx.date, amount: tx.amount, reason: "subcent_or_invalid_amount" });
      violations.push({
        id: `SUBCENT_AMOUNT:${tx.id}`,
        invariant: "INV-1",
        code: "SUBCENT_AMOUNT",
        severity: "warning",
        title: `Skipped tx ${tx.id} with unsupported amount precision`,
        detail: `${tx.date} | amount="${tx.amount}": ${err instanceof Error ? err.message : String(err)}`,
        txId: tx.id,
        date: tx.date,
      });
      continue;
    }

    const { tier0Merchant, isMaskedDescriptor } = extractTier0Merchant(tx.original_name);
    eligible.push({ tx, amountCents, tier0Merchant, isMaskedDescriptor });
  }

  return { eligible, skipped, violations };
}

export function fetchUnreviewedTransactions(
  http: HttpClient,
  token: string,
  lookbackDays: number,
  now: Date,
): LunchMoneyTransaction[] {
  const todayIso = formatLocalDateIso(now);
  const startDate = addDaysIso(todayIso, -Math.max(1, Math.floor(lookbackDays)));
  // Local end_date = tomorrow to avoid UTC midnight boundary misses
  const endDate = addDaysIso(todayIso, 1);

  const all: LunchMoneyTransaction[] = [];
  let offset = 0;
  const limit = 1000;

  while (true) {
    const query =
      `start_date=${encodeURIComponent(startDate)}` +
      `&end_date=${encodeURIComponent(endDate)}` +
      `&status=unreviewed` +
      `&include_metadata=true` +
      `&limit=${limit}` +
      `&offset=${offset}`;
    const res = http.fetch({
      url: `${LM_BASE_URL}/transactions?${query}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Lunch Money GET /v2/transactions failed (HTTP ${res.status}): ${res.bodyText}`);
    }
    const parsed = JSON.parse(res.bodyText) as LunchMoneyTransactionsPage;
    const page = Array.isArray(parsed.transactions) ? parsed.transactions : [];
    all.push(...page);
    if (!parsed.has_more || page.length === 0) break;
    offset += page.length;
  }

  return all;
}

export function fetchExpenseLeafCategories(http: HttpClient, token: string): LeafCategory[] {
  const res = http.fetch({
    url: `${LM_BASE_URL}/categories?format=nested`,
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Lunch Money GET /v2/categories failed (HTTP ${res.status}): ${res.bodyText}`);
  }
  const parsed = JSON.parse(res.bodyText) as { categories?: LunchMoneyNestedCategory[] };
  return flattenExpenseLeafCategories(parsed.categories ?? []);
}

export function fetchSingleTransaction(
  http: HttpClient,
  token: string,
  txId: number,
): { ok: true; tx: LunchMoneyTransaction } | { ok: false; status: number; bodyText: string } {
  const res = http.fetch({
    url: `${LM_BASE_URL}/transactions/${txId}`,
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, bodyText: res.bodyText };
  }
  return { ok: true, tx: JSON.parse(res.bodyText) as LunchMoneyTransaction };
}

export function verifyPostWrite(update: PlannedUpdate, returned: LunchMoneyTransaction): Violation | null {
  if (returned.category_id !== update.categoryId) {
    return {
      id: `LM_RULE_CLOBBERED:${update.txId}`,
      invariant: "INV-6",
      code: "LM_RULE_CLOBBERED",
      severity: "error",
      title: `Lunch Money rule overwrote category on tx ${update.txId}`,
      detail: `Expected category_id=${update.categoryId} (${update.categoryLabel}), got ${String(returned.category_id)}. Disable "Run rule on transaction updates" for PayPal rules.`,
      txId: update.txId,
      date: update.date,
    };
  }

  if (returned.status !== "reviewed") {
    return {
      id: `LM_POSTWRITE_MISMATCH:${update.txId}`,
      invariant: "INV-6",
      code: "LM_POSTWRITE_MISMATCH",
      severity: "error",
      title: `Post-write status mismatch on tx ${update.txId}`,
      detail: `Expected status="reviewed", got "${String(returned.status)}".`,
      txId: update.txId,
      date: update.date,
    };
  }

  if (normalizeCompareText(returned.payee) !== normalizeCompareText(update.payee)) {
    return {
      id: `LM_POSTWRITE_MISMATCH:${update.txId}`,
      invariant: "INV-6",
      code: "LM_POSTWRITE_MISMATCH",
      severity: "error",
      title: `Post-write payee mismatch on tx ${update.txId}`,
      detail: `Expected payee="${update.payee}", got "${String(returned.payee)}".`,
      txId: update.txId,
      date: update.date,
    };
  }

  if (normalizeCompareText(returned.notes) !== normalizeCompareText(update.notes)) {
    return {
      id: `LM_POSTWRITE_MISMATCH:${update.txId}`,
      invariant: "INV-6",
      code: "LM_POSTWRITE_MISMATCH",
      severity: "error",
      title: `Post-write notes mismatch on tx ${update.txId}`,
      detail: `Expected notes="${update.notes}", got "${String(returned.notes)}".`,
      txId: update.txId,
      date: update.date,
    };
  }

  return null;
}

export function putSingleUpdate(
  http: HttpClient,
  token: string,
  update: PlannedUpdate,
): { ok: true } | { ok: false; violation: Violation } {
  const pre = fetchSingleTransaction(http, token, update.txId);
  if (!pre.ok) {
    return {
      ok: false,
      violation: {
        id: `LM_PUT_FAILED:${update.txId}`,
        invariant: "INV-6",
        code: "LM_PUT_FAILED",
        severity: "error",
        title: `Pre-PUT check failed for tx ${update.txId} (HTTP ${pre.status})`,
        detail: pre.bodyText || "Failed to re-fetch transaction before apply.",
        txId: update.txId,
        date: update.date,
      },
    };
  }

  if (pre.tx.status !== "unreviewed") {
    return {
      ok: false,
      violation: {
        id: `LM_TOCTOU_STALE:${update.txId}`,
        invariant: "INV-6",
        code: "LM_TOCTOU_STALE",
        severity: "error",
        title: `Skipped stale tx ${update.txId} (status=${pre.tx.status})`,
        detail: `Transaction changed status between Preview and Apply; re-run Scan & Preview.`,
        txId: update.txId,
        date: update.date,
      },
    };
  }

  if (update.expectedUpdatedAt && pre.tx.updated_at && pre.tx.updated_at !== update.expectedUpdatedAt) {
    return {
      ok: false,
      violation: {
        id: `LM_TOCTOU_STALE:${update.txId}`,
        invariant: "INV-6",
        code: "LM_TOCTOU_STALE",
        severity: "error",
        title: `Skipped modified tx ${update.txId}`,
        detail: `Transaction updated_at changed (${update.expectedUpdatedAt} → ${pre.tx.updated_at}) since Preview.`,
        txId: update.txId,
        date: update.date,
      },
    };
  }

  const res = http.fetch({
    url: `${LM_BASE_URL}/transactions/${update.txId}`,
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      payee: update.payee,
      category_id: update.categoryId,
      status: "reviewed",
      notes: update.notes,
    }),
  });

  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      violation: {
        id: `LM_PUT_FAILED:${update.txId}`,
        invariant: "INV-6",
        code: "LM_PUT_FAILED",
        severity: "error",
        title: `PUT /v2/transactions/${update.txId} failed (HTTP ${res.status})`,
        detail: res.bodyText || "Empty error response from Lunch Money API.",
        txId: update.txId,
        date: update.date,
      },
    };
  }

  const returned = JSON.parse(res.bodyText) as LunchMoneyTransaction;
  const mismatch = verifyPostWrite(update, returned);
  if (mismatch) {
    return { ok: false, violation: mismatch };
  }

  return { ok: true };
}
