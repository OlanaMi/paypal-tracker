import { htmlToNormalizedText, normalizePlainText, normalizeSpaces } from "./html.ts";
import {
  addDaysIso,
  isValidIsoDate,
  parseDecimalToCents,
  parsePayPalDate,
  parseRfcDateToIso,
} from "./money.ts";
import {
  MIN_PLAUSIBLE_DATE,
  type DecodedEmail,
  type ParsedPayPalEntry,
  type TemplateId,
  type Violation,
} from "./types.ts";

const EUR_AMOUNT_SRC = "(\\d{1,3}(?:\\.\\d{3})*,\\d{2}|\\d+(?:[.,]\\d{2}))\\s*€(?:\\s*EUR\\b)?";
const NON_EUR_AMOUNT_RE =
  /\d+(?:[.,]\d{2})\s*(?:£|\$|(?:GBP|USD|CHF|JPY|PLN|SEK|NOK|DKK|CAD|AUD)(?=$|[^A-Za-z]))|[£$]\s*\d+(?:[.,]\d{2})/i;

const IGNORED_SUBJECT_PATTERNS: RegExp[] = [
  /\bis almost ready\b/i,
  /\blogin from a new device\b/i,
  /\badded another way to log in\b/i,
  /\byour paypal transaction has changed\b/i,
  /\bbezahlung nach 30 tagen:\s*about your\b/i,
  /\byou['’]ve got money\b/i,
  /\bmore details on your shipment\b/i,
  /\bverification code\b/i,
  /\bconfirm your email\b/i,
];

const IGNORE_HEADER_ROWS = new Set([
  "description",
  "unit price",
  "qty",
  "amount",
  "shipping and handling",
  "subtotal",
  "total",
  "payment",
  "tax",
  "discount",
  "handling",
  "insurance",
]);

export function normalizeMerchantKey(name: string): string {
  return normalizeSpaces(name)
    .toLowerCase()
    .replace(/\.\.\.+$/g, "")
    .replace(/[^a-z0-9äöüß]+/gi, " ")
    .trim();
}

export function isIgnoredEmail(subject: string): boolean {
  const s = normalizeSpaces(subject).trim();
  return IGNORED_SUBJECT_PATTERNS.some((re) => re.test(s));
}

function cleanMerchant(raw: string): string {
  return normalizeSpaces(raw)
    .replace(/\s*\.\.\.+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function makeParseViolation(
  code: Violation["code"],
  email: DecodedEmail,
  templateId: TemplateId | "UNKNOWN",
  title: string,
  detail: string,
): Violation {
  return {
    id: `${code}:${email.messageId}`,
    invariant: "INV-3",
    code,
    severity: "error",
    title,
    detail,
    messageId: email.messageId,
    templateId,
    date: email.internalDateIso ?? parseRfcDateToIso(email.dateHeader) ?? undefined,
  };
}

function isPlausibleDate(isoDate: string | null, todayIso: string): isoDate is string {
  if (!isoDate || !isValidIsoDate(isoDate)) return false;
  const maxDate = addDaysIso(todayIso, 760);
  return isoDate >= MIN_PLAUSIBLE_DATE && isoDate <= maxDate;
}

function fallbackEmailDate(email: DecodedEmail): string | null {
  return parseRfcDateToIso(email.dateHeader) ?? email.internalDateIso ?? null;
}

function extractEurCents(text: string, re: RegExp): number | null {
  const m = text.match(re);
  if (!m?.[1]) return null;
  try {
    const cents = parseDecimalToCents(m[1]);
    return cents !== 0 ? Math.abs(cents) : null;
  } catch {
    return null;
  }
}

function extractLabelValue(lines: string[], labelRe: RegExp): string | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(labelRe);
    if (!m) continue;
    const inline = (m[1] ?? "").replace(/^\|\s*/, "").trim();
    if (inline && inline !== "|") {
      // If pipe-delimited, return text right after the first pipe if label was matched before pipe
      const parts = inline.split("|").map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) return parts[0];
    }
    // Otherwise look at the next non-empty line
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const next = lines[j].replace(/^\|\s*/, "").trim();
      if (next && next !== "|") {
        return next.split("|")[0].trim();
      }
    }
  }
  return null;
}

function extractDateAfterLabel(text: string, labelRe: RegExp): string | null {
  const m = text.match(labelRe);
  if (!m?.[1]) return null;
  return parsePayPalDate(m[1]);
}

function extractT2Items(lines: string[]): string {
  const startIdx = lines.findIndex((l) => /^Description\b/i.test(l));
  if (startIdx < 0) return "";

  const items: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^(Shipping and handling|Subtotal|Total|Payment\b|Transaction Summary)\b/i.test(line)) {
      break;
    }
    if (/^(Unit price|Qty|Amount)$/i.test(line)) continue;
    // Skip price-only or qty-only lines
    if (new RegExp(`^${EUR_AMOUNT_SRC}$`, "i").test(line)) continue;
    if (/^\d+$/.test(line)) continue;

    const firstCell = line.split("|")[0].trim();
    if (!firstCell) continue;
    if (IGNORE_HEADER_ROWS.has(firstCell.toLowerCase())) continue;
    if (new RegExp(`^${EUR_AMOUNT_SRC}$`, "i").test(firstCell)) continue;
    if (/^\d+$/.test(firstCell)) continue;
    if (firstCell.length < 2) continue;
    items.push(firstCell);
  }
  return items.slice(0, 6).join(", ");
}

function buildEntry(params: {
  entryId: string;
  messageId: string;
  templateId: TemplateId;
  family: ParsedPayPalEntry["family"];
  merchant: string;
  amountCents: number;
  effectiveDate: string;
  details: string;
  isRefund: boolean;
  hasRichDetails: boolean;
  sourcePriority: number;
}): ParsedPayPalEntry {
  const merchant = cleanMerchant(params.merchant);
  return {
    ...params,
    merchant,
    normalizedMerchant: normalizeMerchantKey(merchant),
    details: normalizeSpaces(params.details).replace(/\s+/g, " ").trim(),
  };
}

function getNormalizedContent(email: DecodedEmail): { text: string; lines: string[] } {
  const htmlNorm = email.htmlText ? htmlToNormalizedText(email.htmlText) : "";
  const plainNorm = email.plainText ? normalizePlainText(email.plainText) : "";
  const text = htmlNorm.length >= 20 ? htmlNorm : plainNorm;
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return { text, lines };
}

export interface EmailParseOutcome {
  entries: ParsedPayPalEntry[];
  ignored: boolean;
  violations: Violation[];
}

export function parsePayPalEmail(email: DecodedEmail, todayIso: string): EmailParseOutcome {
  const subject = normalizeSpaces(email.subject).trim();
  if (!subject || isIgnoredEmail(subject)) {
    return { entries: [], ignored: true, violations: [] };
  }

  const { text, lines } = getNormalizedContent(email);

  // T6a: Welcome to PayPal Ratenzahlung (installment plan schedule expansion)
  if (/^Welcome to PayPal Ratenzahlung$/i.test(subject)) {
    return parseT6aRatenzahlungWelcome(email, text, todayIso);
  }

  // T6b: Ratenzahlung reminder (inconsistent)
  if (/^Your PayPal Ratenzahlung payment will be debited soon$/i.test(subject)) {
    return parseT6bRatenzahlungReminder(email, text, lines, todayIso);
  }

  // T5a: Pay in 30 days origin (both subject variants)
  const t5a =
    subject.match(/^You['’]ll pay in 30 days for your purchase at\s+(.+)$/i) ??
    subject.match(/^Your purchase at\s+(.+?)\s*[-–—]\s*You['’]ll pay in 30 days$/i);
  if (t5a) {
    return parseT5aPayIn30Origin(email, t5a[1], text, todayIso);
  }

  // T5b: Debited soon reminder
  if (/^Your PayPal payment will be debited soon$/i.test(subject)) {
    return parseT5bDebitedSoon(email, text, lines, todayIso);
  }

  // T7: Refund (settled or "is on the way" notice)
  const t7 = subject.match(/^You have a refund from\s+(.+)$/i);
  if (t7) {
    return parseT7Refund(email, t7[1], text, lines, todayIso, 30);
  }
  const t7OnTheWay = subject.match(/^Your refund from\s+(.+?)\s+is\s+on the way$/i);
  if (t7OnTheWay) {
    return parseT7Refund(email, t7OnTheWay[1], text, lines, todayIso, 20);
  }

  // T1: Receipt for Your Payment to <MERCHANT>
  const t1 = subject.match(/^Receipt for Your Payment to\s+(.+)$/i);
  if (t1) {
    return parseT1ReceiptToMerchant(email, t1[1], text, lines, todayIso);
  }

  // T2: Generic receipt
  if (/^Receipt for your PayPal payment$/i.test(subject)) {
    return parseT2GenericReceipt(email, text, lines, todayIso);
  }

  // T3: P2P You sent a payment
  if (/^You sent a payment$/i.test(subject)) {
    return parseT3P2pSent(email, text, lines, todayIso);
  }

  // T4: <MERCHANT>: <amount> € EUR
  const t4 = subject.match(new RegExp(`^(.+?):\\s*${EUR_AMOUNT_SRC}$`, "i"));
  if (t4) {
    return parseT4OrderPlaced(email, t4[1], t4[2], text, lines, todayIso);
  }

  return {
    entries: [],
    ignored: false,
    violations: [
      makeParseViolation(
        "EMAIL_PARSE_FAILED",
        email,
        "UNKNOWN",
        `Unrecognized PayPal email subject: "${subject}"`,
        "Subject did not match any known T1-T7 template or ignore rule.",
      ),
    ],
  };
}

function parseT1ReceiptToMerchant(
  email: DecodedEmail,
  subjectMerchant: string,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const bodyMerchant = cleanMerchant(extractLabelValue(lines, /^Merchant\s*[:|]?\s*(.*)$/i) ?? "");
  const cleanedSubjectMerchant = cleanMerchant(subjectMerchant);
  const merchant =
    bodyMerchant && bodyMerchant.length > cleanedSubjectMerchant.length
      ? bodyMerchant
      : cleanedSubjectMerchant;
  const effectiveDate =
    extractDateAfterLabel(text, /Transaction date\s*[:|]?\s*([^\n|]+)/i) ??
    fallbackEmailDate(email);

  // Prefer bank-debit line ("Paid ... with ... <EUR>") to handle FX and split balance+bank funding.
  // Allow newlines inside a single Paid block without crossing into the next Paid block.
  const paidWithRe = new RegExp(
    `Paid\\b(?:(?!\\bPaid\\b)[\\s\\S]){0,120}?\\bwith\\b((?:(?!\\bPaid\\b)[\\s\\S]){0,200}?${EUR_AMOUNT_SRC})`,
    "gi",
  );
  const paidWithMatches: Array<{ snippet: string; cents: number }> = [];
  let pwMatch: RegExpExecArray | null;
  while ((pwMatch = paidWithRe.exec(text)) !== null) {
    try {
      const cents = Math.abs(parseDecimalToCents(pwMatch[2]));
      if (cents !== 0) {
        paidWithMatches.push({ snippet: pwMatch[1], cents });
      }
    } catch {
      // Ignore malformed candidate snippet
    }
  }
  const nonBalanceMatch = paidWithMatches.find((m) => !/paypal\s+balance/i.test(m.snippet));
  const bankDebitCents = nonBalanceMatch?.cents ?? paidWithMatches[0]?.cents ?? null;
  const hasNonEur = NON_EUR_AMOUNT_RE.test(text);
  let amountCents: number | null = bankDebitCents;

  if (amountCents === null) {
    if (hasNonEur) {
      return {
        entries: [],
        ignored: false,
        violations: [
          makeParseViolation(
            "FX_DEBIT_NEEDS_REVIEW",
            email,
            "T1_RECEIPT_TO_MERCHANT",
            `FX debit email lacks EUR bank-debit line (${merchant})`,
            `Email "${email.subject}" references a foreign currency without an unambiguous EUR bank-debit line.`,
          ),
        ],
      };
    }
    amountCents =
      extractEurCents(text, new RegExp(`\\bTotal\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
      extractEurCents(text, new RegExp(`You paid\\s+${EUR_AMOUNT_SRC}`, "i"));
  }

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T1_RECEIPT_TO_MERCHANT",
          `Failed to parse T1 receipt (${merchant || "unknown merchant"})`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  const itemDesc =
    extractLabelValue(lines, /^Description\s*[:|]?\s*(.*)$/i) ??
    extractLabelValue(lines, /^Item\s*[:|]?\s*(.*)$/i) ??
    "";
  const details = IGNORE_HEADER_ROWS.has(itemDesc.toLowerCase()) ? "" : itemDesc;

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T1_RECEIPT_TO_MERCHANT",
        family: "instant",
        merchant,
        amountCents,
        effectiveDate,
        details,
        isRefund: false,
        hasRichDetails: details.length > 0,
        sourcePriority: 30,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT2GenericReceipt(
  email: DecodedEmail,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const merchant = cleanMerchant(extractLabelValue(lines, /^Payment to\s*[:|]?\s*(.*)$/i) ?? "");
  const effectiveDate =
    extractDateAfterLabel(text, /(?:^|\n)Date\s*[:|]?\s*([^\n|]+)/i) ??
    fallbackEmailDate(email);

  const amountCents =
    extractEurCents(text, new RegExp(`Amount you['’]ll pay\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    extractEurCents(text, new RegExp(`Total amount of this Transaction\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    (NON_EUR_AMOUNT_RE.test(text)
      ? null
      : extractEurCents(text, new RegExp(`(?:^|\\n)Total\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")));

  if (amountCents === null && NON_EUR_AMOUNT_RE.test(text)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "FX_DEBIT_NEEDS_REVIEW",
          email,
          "T2_RECEIPT_GENERIC",
          `FX receipt lacks EUR bank-debit line (${merchant || "unknown merchant"})`,
          `Email "${email.subject}" references a foreign currency without an "Amount you'll pay" EUR line.`,
        ),
      ],
    };
  }

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T2_RECEIPT_GENERIC",
          `Failed to parse T2 generic receipt`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  const details = extractT2Items(lines);
  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T2_RECEIPT_GENERIC",
        family: "instant",
        merchant,
        amountCents,
        effectiveDate,
        details,
        isRefund: false,
        hasRichDetails: details.length > 0,
        sourcePriority: 40,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT3P2pSent(
  email: DecodedEmail,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const sentMatch = text.match(new RegExp(`You sent\\s+${EUR_AMOUNT_SRC}\\s+to\\s+([^\\n|]+)`, "i"));
  const noteLabelMatch = text.match(/Your note to\s+([^\n|]+)/i);
  const merchant = cleanMerchant(sentMatch?.[2] ?? noteLabelMatch?.[1] ?? "");

  const effectiveDate =
    extractDateAfterLabel(text, /Transaction date\s*[:|]?\s*([^\n|]+)/i) ??
    fallbackEmailDate(email);

  const bankDebitCents = extractEurCents(
    text,
    new RegExp(`Paid with\\s*[:|]?[\\s\\S]{0,80}?${EUR_AMOUNT_SRC}`, "i"),
  );
  const amountCents =
    bankDebitCents ??
    (NON_EUR_AMOUNT_RE.test(text)
      ? null
      : extractEurCents(text, new RegExp(`You paid\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
        extractEurCents(text, new RegExp(`Money sent\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")));

  if (amountCents === null && NON_EUR_AMOUNT_RE.test(text)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "FX_DEBIT_NEEDS_REVIEW",
          email,
          "T3_P2P_SENT",
          `FX P2P payment lacks EUR bank-debit line`,
          `Email "${email.subject}" references a foreign currency without an unambiguous EUR debit line.`,
        ),
      ],
    };
  }

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T3_P2P_SENT",
          `Failed to parse T3 P2P payment`,
          `Parsed recipient="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  const note = extractLabelValue(lines, /^Your note to\s+[^|\n]+[:|]?\s*(.*)$/i) ?? "";
  const details = note || "P2P transfer";

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T3_P2P_SENT",
        family: "p2p",
        merchant,
        amountCents,
        effectiveDate,
        details,
        isRefund: false,
        hasRichDetails: Boolean(note),
        sourcePriority: 25,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT4OrderPlaced(
  email: DecodedEmail,
  subjectMerchant: string,
  subjectAmount: string,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const bodyMerchant = extractLabelValue(lines, /^Merchant\s*[:|]?\s*(.*)$/i);
  const rawMerchant =
    bodyMerchant && bodyMerchant.replace(/\.\.\.+$/, "").length > subjectMerchant.replace(/\.\.\.+$/, "").length
      ? bodyMerchant
      : subjectMerchant;
  const merchant = cleanMerchant(rawMerchant);

  const effectiveDate =
    extractDateAfterLabel(text, /Transaction date\s*[:|]?\s*([^\n|]+)/i) ??
    fallbackEmailDate(email);

  let amountCents = extractEurCents(text, new RegExp(`You placed a\\s+${EUR_AMOUNT_SRC}\\s+order`, "i"));
  if (amountCents === null) {
    try {
      amountCents = Math.abs(parseDecimalToCents(subjectAmount));
    } catch {
      amountCents = null;
    }
  }

  if (!merchant || amountCents === null || amountCents === 0 || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T4_ORDER_PLACED",
          `Failed to parse T4 order confirmation`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T4_ORDER_PLACED",
        family: "order_placed",
        merchant,
        amountCents,
        effectiveDate,
        details: "",
        isRefund: false,
        hasRichDetails: false,
        sourcePriority: 10,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT5aPayIn30Origin(
  email: DecodedEmail,
  subjectMerchant: string,
  text: string,
  todayIso: string,
): EmailParseOutcome {
  const merchant = cleanMerchant(subjectMerchant);
  const debitMatch = text.match(
    new RegExp(`We['’]ll debit\\s+${EUR_AMOUNT_SRC}[\\s\\S]{0,120}?\\bon\\s+([A-Za-zÄÖÜäöü0-9.,\\s]+?)(?:\\.|$|\\n)`, "i"),
  );
  const payMatch = text.match(
    new RegExp(`You['’]ll pay\\s+${EUR_AMOUNT_SRC}\\s+on\\s+([A-Za-zÄÖÜäöü0-9.,\\s]+?)(?:\\.|$|\\n)`, "i"),
  );

  const amountRaw = debitMatch?.[1] ?? payMatch?.[1] ?? null;
  const dateRaw = debitMatch?.[2] ?? payMatch?.[2] ?? null;
  let amountCents: number | null = null;
  if (amountRaw) {
    try {
      amountCents = Math.abs(parseDecimalToCents(amountRaw));
    } catch {
      amountCents = null;
    }
  }
  const effectiveDate = dateRaw ? parsePayPalDate(dateRaw) : null;

  if (!merchant || amountCents === null || amountCents === 0 || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T5A_PAY_IN_30_ORIGIN",
          `Failed to parse T5a Pay-in-30 email (${merchant || "unknown"})`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T5A_PAY_IN_30_ORIGIN",
        family: "pay_in_30",
        merchant,
        amountCents,
        effectiveDate,
        details: "Pay in 30 days",
        isRefund: false,
        hasRichDetails: true,
        sourcePriority: 20,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT5bDebitedSoon(
  email: DecodedEmail,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const merchant = cleanMerchant(extractLabelValue(lines, /^Merchant\s*[:|]?\s*(.*)$/i) ?? "");
  const amountCents =
    extractEurCents(text, new RegExp(`Payment amount\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    extractEurCents(text, new RegExp(`Your\\s+${EUR_AMOUNT_SRC}\\s+payment`, "i"));
  const effectiveDate = extractDateAfterLabel(
    text,
    /automatically debited[\s\S]{0,120}?\bon\s+([A-Za-zÄÖÜäöü0-9.,\s]+?)(?:\.|$|\n)/i,
  );

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T5B_DEBITED_SOON",
          `Failed to parse T5b debited-soon reminder`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T5B_DEBITED_SOON",
        family: "pay_in_30",
        merchant,
        amountCents,
        effectiveDate,
        details: "Pay in 30 days",
        isRefund: false,
        hasRichDetails: false,
        sourcePriority: 15,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT6aRatenzahlungWelcome(
  email: DecodedEmail,
  text: string,
  todayIso: string,
): EmailParseOutcome {
  const merchantMatch = text.match(/We['’]ve paid\s+(.+?)\s+on your behalf/i);
  const merchant = cleanMerchant(merchantMatch?.[1] ?? "");

  const scheduleRe = new RegExp(
    `${EUR_AMOUNT_SRC}\\s+on\\s+(\\d{1,2}\\.?\\s+[A-Za-zÄÖÜäöü]+\\s+\\d{4}|\\d{1,2}\\.\\d{1,2}\\.\\d{4}|\\d{4}-\\d{2}-\\d{2})`,
    "gi",
  );

  const seen = new Set<string>();
  const rows: Array<{ amountCents: number; effectiveDate: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = scheduleRe.exec(text)) !== null) {
    let amountCents: number;
    try {
      amountCents = Math.abs(parseDecimalToCents(match[1]));
    } catch {
      continue;
    }
    const effectiveDate = parsePayPalDate(match[2]);
    if (!amountCents || !isPlausibleDate(effectiveDate, todayIso)) continue;
    const key = `${amountCents}:${effectiveDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ amountCents, effectiveDate });
  }

  if (!merchant || rows.length === 0) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T6A_RATENZAHLUNG_WELCOME",
          `Failed to parse Ratenzahlung schedule (${merchant || "unknown merchant"})`,
          `Parsed merchant="${merchant}", installmentsFound=${rows.length}.`,
        ),
      ],
    };
  }

  rows.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  const total = rows.length;
  const entries = rows.map((row, idx) =>
    buildEntry({
      entryId: `${email.messageId}:${idx}`,
      messageId: email.messageId,
      templateId: "T6A_RATENZAHLUNG_WELCOME",
      family: "ratenzahlung",
      merchant,
      amountCents: row.amountCents,
      effectiveDate: row.effectiveDate,
      details: `Ratenzahlung ${idx + 1}/${total}`,
      isRefund: false,
      hasRichDetails: true,
      sourcePriority: 30,
    }),
  );

  return { entries, ignored: false, violations: [] };
}

function parseT6bRatenzahlungReminder(
  email: DecodedEmail,
  text: string,
  lines: string[],
  todayIso: string,
): EmailParseOutcome {
  const merchant = cleanMerchant(extractLabelValue(lines, /^Merchant\s*[:|]?\s*(.*)$/i) ?? "");
  const amountCents =
    extractEurCents(text, new RegExp(`Payment amount\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    extractEurCents(text, new RegExp(`Your\\s+${EUR_AMOUNT_SRC}\\s+payment`, "i"));
  const effectiveDate = extractDateAfterLabel(
    text,
    /automatically debited[\s\S]{0,120}?\bon\s+([A-Za-zÄÖÜäöü0-9.,\s]+?)(?:\.|$|\n)/i,
  );

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T6B_RATENZAHLUNG_REMINDER",
          `Failed to parse T6b Ratenzahlung reminder`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T6B_RATENZAHLUNG_REMINDER",
        family: "ratenzahlung",
        merchant,
        amountCents,
        effectiveDate,
        details: "Ratenzahlung",
        isRefund: false,
        hasRichDetails: false,
        sourcePriority: 15,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function parseT7Refund(
  email: DecodedEmail,
  subjectMerchant: string,
  text: string,
  _lines: string[],
  todayIso: string,
  sourcePriority = 30,
): EmailParseOutcome {
  const merchant = cleanMerchant(subjectMerchant);
  const effectiveDate =
    extractDateAfterLabel(text, /(?:Refund date|Transaction date|(?:^|\n)Date)\s*[:|]?\s*([^\n|]+)/i) ??
    fallbackEmailDate(email);

  const amountCents =
    extractEurCents(text, new RegExp(`Refund amount\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    extractEurCents(text, new RegExp(`Amount refunded\\s*[:|]?\\s*${EUR_AMOUNT_SRC}`, "i")) ??
    extractEurCents(text, new RegExp(`(?:refunded|received)\\s+(?:a\\s+)?${EUR_AMOUNT_SRC}`, "i")) ??
    (NON_EUR_AMOUNT_RE.test(text) ? null : extractEurCents(text, new RegExp(EUR_AMOUNT_SRC, "i")));

  if (amountCents === null && NON_EUR_AMOUNT_RE.test(text)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "FX_REFUND_NEEDS_REVIEW",
          email,
          "T7_REFUND",
          `FX refund email lacks EUR amount (${merchant})`,
          `Refund "${email.subject}" references a foreign currency without a converted EUR refund line.`,
        ),
      ],
    };
  }

  if (!merchant || amountCents === null || !isPlausibleDate(effectiveDate, todayIso)) {
    return {
      entries: [],
      ignored: false,
      violations: [
        makeParseViolation(
          "EMAIL_PARSE_FAILED",
          email,
          "T7_REFUND",
          `Failed to parse T7 refund (${merchant || "unknown merchant"})`,
          `Parsed merchant="${merchant}", amountCents=${String(amountCents)}, date=${String(effectiveDate)}.`,
        ),
      ],
    };
  }

  return {
    entries: [
      buildEntry({
        entryId: `${email.messageId}:0`,
        messageId: email.messageId,
        templateId: "T7_REFUND",
        family: "refund",
        merchant,
        amountCents: -Math.abs(amountCents),
        effectiveDate,
        details: "refund",
        isRefund: true,
        hasRichDetails: true,
        sourcePriority,
      }),
    ],
    ignored: false,
    violations: [],
  };
}

function merchantsCompatibleForDedupe(a: ParsedPayPalEntry, b: ParsedPayPalEntry, allowPrefix: boolean): boolean {
  if (a.normalizedMerchant === b.normalizedMerchant) return true;
  if (!allowPrefix) return false;
  const shorter =
    a.normalizedMerchant.length <= b.normalizedMerchant.length ? a.normalizedMerchant : b.normalizedMerchant;
  const longer =
    a.normalizedMerchant.length <= b.normalizedMerchant.length ? b.normalizedMerchant : a.normalizedMerchant;
  return shorter.length >= 4 && longer.startsWith(shorter);
}

function absDayDiff(aIso: string, bIso: string): number {
  const [ay, am, ad] = aIso.split("-").map(Number);
  const [by, bm, bd] = bIso.split("-").map(Number);
  return Math.abs(Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86_400_000));
}

/**
 * Family-scoped deduplication ONLY:
 * - T5b deduped against T5a (pay_in_30)
 * - T6b deduped against T6a (ratenzahlung)
 * - T4 (order_placed) deduped against T1/T2 (instant)
 * Never collapses two legitimate identical purchases from the same template.
 */
export function deduplicatePayPalEntries(entries: ParsedPayPalEntry[]): ParsedPayPalEntry[] {
  const dropIds = new Set<string>();

  const t5a = entries.filter((e) => e.templateId === "T5A_PAY_IN_30_ORIGIN");
  const t5b = entries.filter((e) => e.templateId === "T5B_DEBITED_SOON");
  for (const reminder of t5b) {
    const matched = t5a.some(
      (origin) =>
        origin.amountCents === reminder.amountCents &&
        absDayDiff(origin.effectiveDate, reminder.effectiveDate) <= 3 &&
        merchantsCompatibleForDedupe(origin, reminder, false),
    );
    if (matched) dropIds.add(reminder.entryId);
  }

  const t6a = entries.filter((e) => e.templateId === "T6A_RATENZAHLUNG_WELCOME");
  const t6b = entries.filter((e) => e.templateId === "T6B_RATENZAHLUNG_REMINDER");
  for (const reminder of t6b) {
    const matched = t6a.some(
      (plan) =>
        plan.amountCents === reminder.amountCents &&
        absDayDiff(plan.effectiveDate, reminder.effectiveDate) <= 3 &&
        merchantsCompatibleForDedupe(plan, reminder, false),
    );
    if (matched) dropIds.add(reminder.entryId);
  }

  const instants = entries.filter((e) => e.family === "instant");
  const orders = entries.filter((e) => e.templateId === "T4_ORDER_PLACED");
  for (const order of orders) {
    const matched = instants.some(
      (inst) =>
        inst.amountCents === order.amountCents &&
        absDayDiff(inst.effectiveDate, order.effectiveDate) <= 3 &&
        merchantsCompatibleForDedupe(inst, order, true),
    );
    if (matched) dropIds.add(order.entryId);
  }

  // Dedupe T7 "is on the way" refund notices (priority 20) against settled T7 refunds (priority 30)
  const settledRefunds = entries.filter((e) => e.templateId === "T7_REFUND" && e.sourcePriority >= 30);
  const pendingRefunds = entries.filter((e) => e.templateId === "T7_REFUND" && e.sourcePriority < 30);
  for (const notice of pendingRefunds) {
    const matched = settledRefunds.some(
      (settled) =>
        settled.amountCents === notice.amountCents &&
        absDayDiff(settled.effectiveDate, notice.effectiveDate) <= 3 &&
        merchantsCompatibleForDedupe(settled, notice, true),
    );
    if (matched) dropIds.add(notice.entryId);
  }

  return entries.filter((e) => !dropIds.has(e.entryId));
}
