import { formatPayee, formatNotes } from "./lunchmoney.ts";
import { diffDaysIso, formatCentsEur } from "./money.ts";
import {
  MATCH_WINDOW_MAX_DAYS,
  MATCH_WINDOW_MIN_DAYS,
  type EligibleTx,
  type MatchedCharge,
  type ParsedPayPalEntry,
  type Violation,
} from "./types.ts";

interface CandidatePair {
  entry: ParsedPayPalEntry;
  deltaDays: number;
}

function getCandidates(tx: EligibleTx, entries: ParsedPayPalEntry[], usedEntryIds: Set<string>): CandidatePair[] {
  const out: CandidatePair[] = [];
  for (const entry of entries) {
    if (usedEntryIds.has(entry.entryId)) continue;
    if (entry.amountCents !== tx.amountCents) continue;
    const deltaDays = diffDaysIso(tx.tx.date, entry.effectiveDate);
    if (deltaDays >= MATCH_WINDOW_MIN_DAYS && deltaDays <= MATCH_WINDOW_MAX_DAYS) {
      out.push({ entry, deltaDays });
    }
  }
  out.sort((a, b) => {
    const d = Math.abs(a.deltaDays) - Math.abs(b.deltaDays);
    if (d !== 0) return d;
    if (b.entry.sourcePriority !== a.entry.sourcePriority) {
      return b.entry.sourcePriority - a.entry.sourcePriority;
    }
    return a.entry.entryId.localeCompare(b.entry.entryId);
  });
  return out;
}

function hasDistinctMerchantsOrDetails(candidates: CandidatePair[]): boolean {
  if (candidates.length < 2) return false;
  const first = candidates[0].entry;
  return candidates.some(
    (c) =>
      c.entry.normalizedMerchant !== first.normalizedMerchant ||
      (c.entry.details !== first.details && c.entry.hasRichDetails && first.hasRichDetails),
  );
}

function findOutOfWindowRatenzahlungHint(tx: EligibleTx, entries: ParsedPayPalEntry[]): string {
  const plans = entries.filter(
    (e) => e.family === "ratenzahlung" && e.amountCents === tx.amountCents,
  );
  if (plans.length === 0) return "";
  const nearest = plans.reduce((best, cur) =>
    Math.abs(diffDaysIso(tx.tx.date, cur.effectiveDate)) <
    Math.abs(diffDaysIso(tx.tx.date, best.effectiveDate))
      ? cur
      : best,
  );
  const delta = diffDaysIso(tx.tx.date, nearest.effectiveDate);
  return ` Hint: found Ratenzahlung installment for ${nearest.merchant} scheduled on ${nearest.effectiveDate} (delta ${delta >= 0 ? "+" : ""}${delta}d — possible early payoff or shifted date).`;
}

/**
 * Reconciles eligible PayPal bank transactions against parsed email ledger entries:
 * - MRV ordering (fewest candidates first) prevents multi-candidate txs from stealing unique matches.
 * - Tier 0 unmasked txs prefer the full email merchant name when uniquely matched; on enrichment
 *   ambiguity they drop email details rather than blocking the valid Tier 0 merchant.
 */
export function matchTransactions(
  eligibleTxs: EligibleTx[],
  entries: ParsedPayPalEntry[],
): { matched: MatchedCharge[]; violations: Violation[] } {
  const usedEntryIds = new Set<string>();
  const matched: MatchedCharge[] = [];
  const violations: Violation[] = [];

  // Process exact-constrained Tier 1 masked transactions before Tier 0 enrichments,
  // and within each group order by MRV (candidate count ascending, then |deltaDays|).
  const initialOrdered = [...eligibleTxs].sort((a, b) => {
    if (a.isMaskedDescriptor !== b.isMaskedDescriptor) {
      return a.isMaskedDescriptor ? -1 : 1;
    }
    const ca = getCandidates(a, entries, usedEntryIds);
    const cb = getCandidates(b, entries, usedEntryIds);
    if (ca.length !== cb.length) return ca.length - cb.length;
    const da = ca.length > 0 ? Math.abs(ca[0].deltaDays) : Number.MAX_SAFE_INTEGER;
    const db = cb.length > 0 ? Math.abs(cb[0].deltaDays) : Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    const dateCmp = a.tx.date.localeCompare(b.tx.date);
    if (dateCmp !== 0) return dateCmp;
    return a.tx.id - b.tx.id;
  });

  // Dynamic MRV loop over masked txs so consuming an entry updates remaining degrees
  const pendingMasked = initialOrdered.filter((t) => t.isMaskedDescriptor);
  const tier0List = initialOrdered.filter((t) => !t.isMaskedDescriptor);

  while (pendingMasked.length > 0) {
    pendingMasked.sort((a, b) => {
      const ca = getCandidates(a, entries, usedEntryIds);
      const cb = getCandidates(b, entries, usedEntryIds);
      if (ca.length !== cb.length) return ca.length - cb.length;
      const da = ca.length > 0 ? Math.abs(ca[0].deltaDays) : Number.MAX_SAFE_INTEGER;
      const db = cb.length > 0 ? Math.abs(cb[0].deltaDays) : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return a.tx.date.localeCompare(b.tx.date) || a.tx.id - b.tx.id;
    });

    const current = pendingMasked.shift()!;
    const candidates = getCandidates(current, entries, usedEntryIds);

    if (candidates.length === 0) {
      const hint = findOutOfWindowRatenzahlungHint(current, entries);
      violations.push({
        id: `MISSING_PAYPAL_RECEIPT:${current.tx.id}`,
        invariant: "INV-4",
        code: "MISSING_PAYPAL_RECEIPT",
        severity: "error",
        title: `No matching PayPal receipt for tx ${current.tx.id}`,
        detail: `${current.tx.date} | ${formatCentsEur(current.amountCents)} — masked descriptor, 0 email matches in [${MATCH_WINDOW_MIN_DAYS}, +${MATCH_WINDOW_MAX_DAYS}] days.${hint}`,
        txId: current.tx.id,
        date: current.tx.date,
        amountCents: current.amountCents,
      });
      continue;
    }

    if (hasDistinctMerchantsOrDetails(candidates)) {
      const summary = candidates
        .map((c) => `${c.entry.merchant} (${c.entry.effectiveDate}, ${c.entry.templateId})`)
        .join("; ");
      violations.push({
        id: `AMBIGUOUS_RECEIPT_MATCH:${current.tx.id}`,
        invariant: "INV-4",
        code: "AMBIGUOUS_RECEIPT_MATCH",
        severity: "error",
        title: `Ambiguous PayPal receipt match for tx ${current.tx.id}`,
        detail: `${current.tx.date} | ${formatCentsEur(current.amountCents)} matched ${candidates.length} distinct candidates: ${summary}.`,
        txId: current.tx.id,
        date: current.tx.date,
        amountCents: current.amountCents,
      });
      continue;
    }

    const best = candidates[0].entry;
    usedEntryIds.add(best.entryId);
    matched.push({
      eligible: current,
      matchTier: "tier1_email",
      merchant: best.merchant,
      details: best.details,
      matchedEntryId: best.entryId,
      templateId: best.templateId,
      payee: formatPayee(best.merchant),
      notes: formatNotes(best.details),
    });
  }

  for (const current of tier0List) {
    const bankMerchant = current.tier0Merchant!;
    const candidates = getCandidates(current, entries, usedEntryIds);

    if (candidates.length === 0 || hasDistinctMerchantsOrDetails(candidates)) {
      // Tier 0 enrichment is optional: on ambiguity or miss, keep bank merchant and drop details.
      matched.push({
        eligible: current,
        matchTier: "tier0_bank",
        merchant: bankMerchant,
        details: "",
        matchedEntryId: null,
        templateId: null,
        payee: formatPayee(bankMerchant),
        notes: formatNotes(""),
      });
      continue;
    }

    const best = candidates[0].entry;
    usedEntryIds.add(best.entryId);
    // Prefer full email merchant over potentially SEPA-truncated bank descriptor
    const chosenMerchant =
      best.merchant.length >= bankMerchant.length ? best.merchant : bankMerchant;
    matched.push({
      eligible: current,
      matchTier: "tier0_enriched",
      merchant: chosenMerchant,
      details: best.details,
      matchedEntryId: best.entryId,
      templateId: best.templateId,
      payee: formatPayee(chosenMerchant),
      notes: formatNotes(best.details),
    });
  }

  return { matched, violations };
}
