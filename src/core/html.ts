export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&#8239;|&#x202F;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&euro;/gi, "€")
    .replace(/&pound;/gi, "£")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&ndash;|&mdash;/gi, "-")
    .replace(/&bull;|&#8226;/gi, "•")
    .replace(/&copy;/gi, "©")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    });
}

export function normalizeSpaces(input: string): string {
  return input.replace(/[\u00A0\u202F\u2007\u200B\uFEFF]/g, " ");
}

/**
 * Strips <head>, <style>, <script>, HTML comments, and tags while preserving
 * line breaks and table-cell boundaries as " | " delimiters.
 */
export function htmlToNormalizedText(html: string): string {
  if (!html) return "";
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, " ");

  const decoded = normalizeSpaces(decodeHtmlEntities(stripped));
  return decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").replace(/^(\|\s*)+|(\s*\|)+$/g, "").trim())
    .filter((line) => line.length > 0 && line !== "|")
    .join("\n");
}

export function normalizePlainText(text: string): string {
  if (!text) return "";
  return normalizeSpaces(decodeHtmlEntities(text))
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}
