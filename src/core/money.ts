const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  januar: 1,
  jänner: 1,
  feb: 2,
  february: 2,
  februar: 2,
  mar: 3,
  march: 3,
  mär: 3,
  maerz: 3,
  märz: 3,
  apr: 4,
  april: 4,
  may: 5,
  mai: 5,
  jun: 6,
  june: 6,
  juni: 6,
  jul: 7,
  july: 7,
  juli: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  okt: 10,
  oktober: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
  dez: 12,
  dezember: 12,
};

/**
 * Parses an EU or US decimal amount string (e.g. "1.399,00", "28,65", "474.8000", "-12.34")
 * into exact integer cents. Throws on malformed or non-zero sub-cent fractions.
 */
export function parseDecimalToCents(raw: string): number {
  const cleaned = raw
    .replace(/[\u00A0\u202F\s]/g, "")
    .replace(/[€£$]|EUR|GBP|USD/gi, "");

  if (!cleaned) {
    throw new Error(`Empty monetary amount: "${raw}"`);
  }

  let sign = 1;
  let num = cleaned;
  if (num.startsWith("-")) {
    sign = -1;
    num = num.slice(1);
  } else if (num.startsWith("+")) {
    num = num.slice(1);
  }

  if (!/^\d[\d.,]*$/.test(num)) {
    throw new Error(`Malformed monetary amount: "${raw}"`);
  }

  const lastComma = num.lastIndexOf(",");
  const lastDot = num.lastIndexOf(".");
  let normalized: string;

  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      // German/EU: 1.399,00
      normalized = num.replace(/\./g, "").replace(",", ".");
    } else {
      // US/UK: 1,399.00
      normalized = num.replace(/,/g, "");
    }
  } else if (lastComma >= 0) {
    const afterComma = num.length - lastComma - 1;
    if (afterComma === 3 && /^\d{1,3}(,\d{3})+$/.test(num)) {
      // US thousands without decimals: 1,399
      normalized = num.replace(/,/g, "");
    } else {
      // EU decimal comma: 28,65
      normalized = num.replace(",", ".");
    }
  } else if (lastDot >= 0) {
    const afterDot = num.length - lastDot - 1;
    if (afterDot === 3 && /^\d{1,3}(\.\d{3})+$/.test(num)) {
      // EU thousands without decimals: 1.399
      normalized = num.replace(/\./g, "");
    } else {
      normalized = num;
    }
  } else {
    normalized = num;
  }

  const parts = normalized.split(".");
  if (parts.length > 2) {
    throw new Error(`Ambiguous decimal separators in amount: "${raw}"`);
  }

  const intPart = parts[0] || "0";
  const fracPart = parts[1] ?? "";
  if (!/^\d+$/.test(intPart) || (fracPart && !/^\d+$/.test(fracPart))) {
    throw new Error(`Invalid numeric digits in amount: "${raw}"`);
  }

  if (fracPart.length > 2) {
    const extra = fracPart.slice(2);
    if (!/^0+$/.test(extra)) {
      throw new Error(`Sub-cent precision not supported: "${raw}"`);
    }
  }

  const centsDigits = fracPart.slice(0, 2).padEnd(2, "0");
  const absCents = Number(intPart) * 100 + Number(centsDigits);
  if (!Number.isSafeInteger(absCents)) {
    throw new Error(`Amount overflows safe integer cents: "${raw}"`);
  }
  return sign * absCents;
}

/**
 * Parses a Lunch Money API v2 decimal amount string (strict dot-decimal, up to 4 decimals).
 * Rejects any non-zero sub-cent digit (e.g. "12.345", "10.1234").
 */
export function parseApiAmountToCents(raw: string): number {
  const cleaned = raw.trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    throw new Error(`Malformed API monetary amount: "${raw}"`);
  }
  const sign = cleaned.startsWith("-") ? -1 : 1;
  const unsigned = cleaned.replace(/^[+-]/, "");
  const [intPart, fracPart = ""] = unsigned.split(".");
  if (fracPart.length > 2 && !/^0+$/.test(fracPart.slice(2))) {
    throw new Error(`Sub-cent precision not supported: "${raw}"`);
  }
  const centsDigits = fracPart.slice(0, 2).padEnd(2, "0");
  const absCents = Number(intPart) * 100 + Number(centsDigits);
  if (!Number.isSafeInteger(absCents)) {
    throw new Error(`Amount overflows safe integer cents: "${raw}"`);
  }
  return sign * absCents;
}

export function formatCentsEur(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const euros = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${sign}€${euros}.${rem}`;
}

export function formatLocalDateIso(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
    dt.getUTCDate(),
  ).padStart(2, "0")}`;
}

export function diffDaysIso(aIso: string, bIso: string): number {
  const [ay, am, ad] = aIso.split("-").map(Number);
  const [by, bm, bd] = bIso.split("-").map(Number);
  const aMs = Date.UTC(ay, am - 1, ad);
  const bMs = Date.UTC(by, bm - 1, bd);
  return Math.round((aMs - bMs) / 86_400_000);
}

export function toUtcEpochSeconds(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 1000);
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/**
 * Parses English or German PayPal dates such as:
 * - "25 Dec 2026"
 * - "25 December 2026"
 * - "2 January 2027"
 * - "25. Dezember 2026"
 * - "Dec 25, 2026"
 * - "2026-12-25"
 * - "25.12.2026"
 */
export function parsePayPalDate(raw: string): string | null {
  const cleaned = raw.replace(/[\u00A0\u202F]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  // ISO: YYYY-MM-DD
  const iso = cleaned.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return isValidIsoDate(candidate) ? candidate : null;
  }

  // German numeric: DD.MM.YYYY
  const deNum = cleaned.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
  if (deNum) {
    const candidate = `${deNum[3]}-${deNum[2].padStart(2, "0")}-${deNum[1].padStart(2, "0")}`;
    return isValidIsoDate(candidate) ? candidate : null;
  }

  // DMY with month name: "25 Dec 2026", "26 September 2026", "25. Dezember 2026"
  const dmy = cleaned.match(/\b(\d{1,2})\.?\s+([A-Za-zÄÖÜäöü]+)\.?\s+(\d{4})\b/);
  if (dmy) {
    const monthNum = MONTHS[dmy[2].toLowerCase()];
    if (monthNum) {
      const candidate = `${dmy[3]}-${String(monthNum).padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
      return isValidIsoDate(candidate) ? candidate : null;
    }
  }

  // MDY with month name: "Dec 25, 2026"
  const mdy = cleaned.match(/\b([A-Za-zÄÖÜäöü]+)\.?\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (mdy) {
    const monthNum = MONTHS[mdy[1].toLowerCase()];
    if (monthNum) {
      const candidate = `${mdy[3]}-${String(monthNum).padStart(2, "0")}-${mdy[2].padStart(2, "0")}`;
      return isValidIsoDate(candidate) ? candidate : null;
    }
  }

  return null;
}

export function parseRfcDateToIso(dateHeader: string): string | null {
  if (!dateHeader) return null;
  const ms = Date.parse(dateHeader);
  if (Number.isNaN(ms)) return null;
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
    dt.getUTCDate(),
  ).padStart(2, "0")}`;
}
