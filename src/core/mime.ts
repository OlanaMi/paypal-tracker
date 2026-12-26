import { type DecodedEmail, type GmailHeader, type GmailMessageResource, type GmailMimePart } from "./types.ts";

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Pure-JS base64url -> UTF-8 decoder (works identically in Node 24 and GAS V8
 * without relying on Buffer, atob, or Utilities.base64DecodeWebSafe).
 */
export function decodeBase64UrlUtf8(input: string): string {
  if (!input) return "";
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const bytes: number[] = [];

  let i = 0;
  while (i < normalized.length) {
    const c1 = BASE64_CHARS.indexOf(normalized[i++]);
    const c2 = BASE64_CHARS.indexOf(normalized[i++]);
    const ch3 = normalized[i++];
    const ch4 = normalized[i++];
    const c3 = ch3 === "=" || ch3 === undefined ? -1 : BASE64_CHARS.indexOf(ch3);
    const c4 = ch4 === "=" || ch4 === undefined ? -1 : BASE64_CHARS.indexOf(ch4);

    if (c1 < 0 || c2 < 0) break;
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) {
      bytes.push(((c2 & 15) << 4) | (c3 >> 2));
      if (c4 >= 0) {
        bytes.push(((c3 & 3) << 6) | c4);
      }
    }
  }

  return decodeUtf8Bytes(bytes);
}

function decodeUtf8Bytes(bytes: number[]): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b1 = bytes[i++];
    if (b1 < 0x80) {
      out += String.fromCharCode(b1);
    } else if ((b1 & 0xe0) === 0xc0 && i < bytes.length) {
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b1 & 0x1f) << 6) | b2);
    } else if ((b1 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b1 & 0x0f) << 12) | (b2 << 6) | b3);
    } else if ((b1 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const b4 = bytes[i++] & 0x3f;
      let cp = ((b1 & 0x07) << 18) | (b2 << 12) | (b3 << 6) | b4;
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += "\uFFFD";
    }
  }
  return out;
}

function getHeader(headers: GmailHeader[] | undefined, name: string): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  const match = headers.find((h) => h.name.toLowerCase() === lower);
  return match?.value?.trim() ?? "";
}

function collectMimeBodies(part: GmailMimePart | undefined, acc: { plain: string[]; html: string[] }): void {
  if (!part) return;
  const mimeType = (part.mimeType ?? "").toLowerCase();

  if (part.body?.data) {
    if (mimeType === "text/plain") {
      acc.plain.push(decodeBase64UrlUtf8(part.body.data));
    } else if (mimeType === "text/html") {
      acc.html.push(decodeBase64UrlUtf8(part.body.data));
    }
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectMimeBodies(child, acc);
    }
  }
}

export function decodeGmailMessage(msg: GmailMessageResource): DecodedEmail {
  const headers = msg.payload?.headers;
  const acc = { plain: [] as string[], html: [] as string[] };
  collectMimeBodies(msg.payload, acc);

  let internalDateIso: string | null = null;
  if (msg.internalDate && /^\d+$/.test(msg.internalDate)) {
    const dt = new Date(Number(msg.internalDate));
    if (!Number.isNaN(dt.getTime())) {
      internalDateIso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
        dt.getUTCDate(),
      ).padStart(2, "0")}`;
    }
  }

  return {
    messageId: msg.id,
    subject: getHeader(headers, "Subject"),
    from: getHeader(headers, "From"),
    dateHeader: getHeader(headers, "Date"),
    internalDateIso,
    plainText: acc.plain.join("\n"),
    htmlText: acc.html.join("\n"),
  };
}
