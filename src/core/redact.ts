import { type DebugLog } from "./types.ts";

const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9\s]{10,30}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY_RE = /\b(AIza[0-9A-Za-z_-]{20,}|lm_[0-9A-Za-z_-]{16,})\b/g;

export function redactText(input: string, extraSecrets: string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      out = out.split(trimmed).join("[REDACTED_SECRET]");
    }
  }
  out = out
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(API_KEY_RE, "[REDACTED_KEY]")
    .replace(IBAN_RE, (m) => `${m.slice(0, 2)}********************`)
    .replace(EMAIL_RE, "[REDACTED_EMAIL]");
  return out;
}

export function redactDebugLog(log: DebugLog, extraSecrets: string[] = []): DebugLog {
  const serialized = JSON.stringify(log);
  const redacted = redactText(serialized, extraSecrets);
  return JSON.parse(redacted) as DebugLog;
}
