import { deduplicatePayPalEntries, parsePayPalEmail } from "./email_parser.ts";
import { classifyMatchedCharges } from "./gemini.ts";
import {
  fetchExpenseLeafCategories,
  fetchUnreviewedTransactions,
  filterEligiblePayPalTxs,
  putSingleUpdate,
} from "./lunchmoney.ts";
import { matchTransactions } from "./matcher.ts";
import { decodeGmailMessage } from "./mime.ts";
import {
  addDaysIso,
  formatCentsEur,
  formatLocalDateIso,
  toUtcEpochSeconds,
} from "./money.ts";
import { redactDebugLog } from "./redact.ts";
import {
  DEFAULT_LOOKBACK_DAYS,
  MAX_MESSAGES_PER_QUERY,
  type ApplyPlanResult,
  type ApplyTxOutcome,
  type DebugLog,
  type LeafCategory,
  type ParsedPayPalEntry,
  type PipelineDeps,
  type PlannedUpdate,
  type ScanPreviewResult,
  type Violation,
} from "./types.ts";

export interface GmailQuerySpec {
  label: "Q1_RECENT" | "Q2_RATENZAHLUNG";
  query: string;
}

export function buildGmailQueries(oldestTxDate: string): GmailQuerySpec[] {
  const q1StartIso = addDaysIso(oldestTxDate, -45);
  const q1Epoch = toUtcEpochSeconds(q1StartIso);
  return [
    {
      label: "Q1_RECENT",
      query: `in:all from:service@paypal.de after:${q1Epoch}`,
    },
    {
      label: "Q2_RATENZAHLUNG",
      query: `in:all from:service@paypal.de subject:"Welcome to PayPal Ratenzahlung" newer_than:26m`,
    },
  ];
}

function categoryLabel(cat: LeafCategory): string {
  return cat.group ? `${cat.group} → ${cat.name}` : cat.name;
}

export function runScanAndPreview(
  deps: PipelineDeps,
  opts: { lookbackDays?: number } = {},
): ScanPreviewResult {
  const now = deps.now ? deps.now() : new Date();
  const todayIso = formatLocalDateIso(now);
  const lookbackDays = Math.max(1, Math.floor(opts.lookbackDays ?? deps.settings.lookbackDays ?? DEFAULT_LOOKBACK_DAYS));
  const extraSecrets = [deps.settings.lmToken, deps.settings.geminiApiKey];

  if (!deps.settings.lmToken.trim()) {
    throw new Error("Missing LM_TOKEN in Settings.");
  }
  if (!deps.settings.geminiApiKey.trim()) {
    throw new Error("Missing GEMINI_API_KEY in Settings.");
  }

  let transactions;
  let categories;
  try {
    transactions = fetchUnreviewedTransactions(deps.http, deps.settings.lmToken, lookbackDays, now);
    categories = fetchExpenseLeafCategories(deps.http, deps.settings.lmToken);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const v: Violation = {
      id: "TX_QUERY_FAILED:LM",
      invariant: "INV-1",
      code: "TX_QUERY_FAILED",
      severity: "error",
      title: "Lunch Money API query failed",
      detail: message,
    };
    const debugLog = redactDebugLog(
      {
        timestamp: now.toISOString(),
        phase: "scan_preview",
        lookbackDays,
        gmailQueries: [],
        uniqueMessageCount: 0,
        ignoredEmailCount: 0,
        parsedEntryCount: 0,
        dedupedEntryCount: 0,
        candidateTxCount: 0,
        candidateTxs: [],
        parsedEntries: [],
        matchedCount: 0,
        violationCount: 1,
        skippedCount: 0,
        violations: [v],
        skipped: [],
      },
      extraSecrets,
    );
    return {
      summary: "Scan stopped: Lunch Money API query failed.",
      plannedUpdates: [],
      violations: [v],
      skipped: [],
      debugLog,
    };
  }

  const { eligible, skipped, violations: inv1Violations } = filterEligiblePayPalTxs(transactions);
  const violations: Violation[] = [...inv1Violations];

  const oldestTxDate =
    eligible.length > 0
      ? eligible.reduce((min, e) => (e.tx.date < min ? e.tx.date : min), eligible[0].tx.date)
      : addDaysIso(todayIso, -lookbackDays);

  const querySpecs = buildGmailQueries(oldestTxDate);
  const gmailQueryStats: DebugLog["gmailQueries"] = [];
  const uniqueIds = new Set<string>();

  if (eligible.length > 0) {
    for (const spec of querySpecs) {
      let res;
      try {
        res = deps.gmail.listMessageIds(spec.query, MAX_MESSAGES_PER_QUERY);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        violations.push({
          id: `GMAIL_QUERY_FAILED:${spec.label}`,
          invariant: "INV-2",
          code: "GMAIL_QUERY_FAILED",
          severity: "error",
          title: `Gmail query failed (${spec.label})`,
          detail: message,
        });
        const debugLog = redactDebugLog(
          {
            timestamp: now.toISOString(),
            phase: "scan_preview",
            lookbackDays,
            gmailQueries: gmailQueryStats,
            uniqueMessageCount: uniqueIds.size,
            ignoredEmailCount: 0,
            parsedEntryCount: 0,
            dedupedEntryCount: 0,
            candidateTxCount: eligible.length,
            candidateTxs: eligible.map((e) => ({
              id: e.tx.id,
              date: e.tx.date,
              amount: e.tx.amount,
              currency: e.tx.currency,
              status: e.tx.status,
              original_name: e.tx.original_name ?? "",
              tier0Merchant: e.tier0Merchant,
              isMaskedDescriptor: e.isMaskedDescriptor,
            })),
            parsedEntries: [],
            matchedCount: 0,
            violationCount: violations.length,
            skippedCount: skipped.length,
            violations,
            skipped,
          },
          extraSecrets,
        );
        return {
          summary: `Scan stopped: Gmail query ${spec.label} failed.`,
          plannedUpdates: [],
          violations,
          skipped,
          debugLog,
        };
      }

      gmailQueryStats.push({
        label: spec.label,
        query: spec.query,
        count: res.ids.length,
        capped: res.capped,
      });

      if (res.capped) {
        violations.push({
          id: `GMAIL_MESSAGE_CAP_HIT:${spec.label}`,
          invariant: "INV-2",
          code: "GMAIL_MESSAGE_CAP_HIT",
          severity: "warning",
          title: `Gmail query ${spec.label} hit cap (${MAX_MESSAGES_PER_QUERY})`,
          detail: "Older matching emails may have been truncated; narrow lookbackDays if receipts appear missing.",
        });
      }

      for (const id of res.ids) uniqueIds.add(id);
    }
  }

  let ignoredEmailCount = 0;
  const rawEntries: ParsedPayPalEntry[] = [];

  if (eligible.length > 0 && uniqueIds.size > 0) {
    const messages = deps.gmail.getMessages(Array.from(uniqueIds));
    for (const msg of messages) {
      const decoded = decodeGmailMessage(msg);
      const outcome = parsePayPalEmail(decoded, todayIso);
      if (outcome.ignored) {
        ignoredEmailCount++;
        continue;
      }
      rawEntries.push(...outcome.entries);
      violations.push(...outcome.violations);
    }
  }

  const dedupedEntries = deduplicatePayPalEntries(rawEntries);
  const { matched, violations: matchViolations } = matchTransactions(eligible, dedupedEntries);
  violations.push(...matchViolations);

  const { assignments, violations: aiViolations } = classifyMatchedCharges({
    http: deps.http,
    apiKey: deps.settings.geminiApiKey,
    model: deps.settings.geminiModel,
    categories,
    categoryHints: deps.settings.categoryHints,
    charges: matched,
  });
  violations.push(...aiViolations);

  const plannedUpdates: PlannedUpdate[] = [];
  for (const m of matched) {
    const cat = assignments.get(m.eligible.tx.id);
    if (!cat) continue;
    plannedUpdates.push({
      txId: m.eligible.tx.id,
      date: m.eligible.tx.date,
      amountCents: m.eligible.amountCents,
      amountEur: formatCentsEur(m.eligible.amountCents),
      originalPayee: m.eligible.tx.payee,
      expectedUpdatedAt: m.eligible.tx.updated_at ?? null,
      payee: m.payee,
      categoryId: cat.id,
      categoryLabel: categoryLabel(cat),
      notes: m.notes,
      matchTier: m.matchTier,
      templateId: m.templateId,
    });
  }

  const debugLog = redactDebugLog(
    {
      timestamp: now.toISOString(),
      phase: "scan_preview",
      lookbackDays,
      gmailQueries: gmailQueryStats,
      uniqueMessageCount: uniqueIds.size,
      ignoredEmailCount,
      parsedEntryCount: rawEntries.length,
      dedupedEntryCount: dedupedEntries.length,
      candidateTxCount: eligible.length,
      candidateTxs: eligible.map((e) => ({
        id: e.tx.id,
        date: e.tx.date,
        amount: e.tx.amount,
        currency: e.tx.currency,
        status: e.tx.status,
        original_name: e.tx.original_name ?? "",
        tier0Merchant: e.tier0Merchant,
        isMaskedDescriptor: e.isMaskedDescriptor,
      })),
      parsedEntries: dedupedEntries.map((e) => ({
        templateId: e.templateId,
        family: e.family,
        effectiveDate: e.effectiveDate,
        amountCents: e.amountCents,
        merchant: e.merchant,
      })),
      matchedCount: matched.length,
      violationCount: violations.length,
      skippedCount: skipped.length,
      violations,
      skipped,
    },
    extraSecrets,
  );

  const summary =
    `Preview ready (emails=${uniqueIds.size}, entries=${dedupedEntries.length}): ` +
    `${plannedUpdates.length} clean update(s), ${violations.length} violation(s), ${skipped.length} skipped.`;

  return {
    summary,
    plannedUpdates,
    violations,
    skipped,
    debugLog,
  };
}

export function runApplyPlan(
  deps: PipelineDeps,
  approvedUpdates: PlannedUpdate[],
): ApplyPlanResult {
  if (!deps.settings.lmToken.trim()) {
    throw new Error("Missing LM_TOKEN in Settings.");
  }

  const acquired = deps.lock.tryLock(15_000);
  if (!acquired) {
    const v: Violation = {
      id: "LM_LOCK_TIMEOUT:APPLY",
      invariant: "INV-6",
      code: "LM_LOCK_TIMEOUT",
      severity: "error",
      title: "Could not acquire apply lock",
      detail: "Another apply operation is already running. Wait a moment and retry.",
    };
    return {
      summary: "Apply aborted: lock timeout.",
      appliedCount: 0,
      failedCount: approvedUpdates.length,
      outcomes: [],
      violations: [v],
    };
  }

  const outcomes: ApplyTxOutcome[] = [];
  const violations: Violation[] = [];
  let appliedCount = 0;
  let failedCount = 0;

  try {
    for (const update of approvedUpdates) {
      const res = putSingleUpdate(deps.http, deps.settings.lmToken, update);
      if (res.ok) {
        appliedCount++;
        outcomes.push({
          txId: update.txId,
          payee: update.payee,
          categoryLabel: update.categoryLabel,
          ok: true,
        });
      } else {
        failedCount++;
        violations.push(res.violation);
        outcomes.push({
          txId: update.txId,
          payee: update.payee,
          categoryLabel: update.categoryLabel,
          ok: false,
          violation: res.violation,
        });
      }
    }
  } finally {
    deps.lock.releaseLock();
  }

  return {
    summary: `Applied ${appliedCount} update(s), ${failedCount} failed.`,
    appliedCount,
    failedCount,
    outcomes,
    violations,
  };
}
