import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deduplicatePayPalEntries,
  parsePayPalEmail,
} from "../src/core/email_parser.ts";
import { decodeBase64UrlUtf8, decodeGmailMessage } from "../src/core/mime.ts";
import { parseApiAmountToCents, parseDecimalToCents, parsePayPalDate } from "../src/core/money.ts";
import { type DecodedEmail } from "../src/core/types.ts";

const TODAY = "2026-12-26";

function makeEmail(overrides: Partial<DecodedEmail>): DecodedEmail {
  return {
    messageId: "msg-1",
    subject: "",
    from: '"service@paypal.de" <service@paypal.de>',
    dateHeader: "Fri, 25 Dec 2026 09:00:00 +0100",
    internalDateIso: "2026-12-25",
    plainText: "",
    htmlText: "",
    ...overrides,
  };
}

function encodeBase64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("money & date parsing", () => {
  it("parses EU/US amounts and rejects sub-cent fractions", () => {
    assert.equal(parseDecimalToCents("1.399,00\u00A0€\u00A0EUR"), 139900);
    assert.equal(parseDecimalToCents("28,65 € EUR"), 2865);
    assert.equal(parseApiAmountToCents("474.8000"), 47480);
    assert.equal(parseApiAmountToCents("-19.99"), -1999);
    assert.throws(() => parseApiAmountToCents("12.345"), /Sub-cent/);
    assert.throws(() => parseApiAmountToCents("10.1234"), /Sub-cent/);
  });

  it("parses English and German PayPal dates", () => {
    assert.equal(parsePayPalDate("25 Dec 2026"), "2026-12-25");
    assert.equal(parsePayPalDate("26 September 2026"), "2026-09-26");
    assert.equal(parsePayPalDate("2 January 2027"), "2027-01-02");
    assert.equal(parsePayPalDate("25. Dezember 2026"), "2026-12-25");
    assert.equal(parsePayPalDate("25.12.2026"), "2026-12-25");
  });
});

describe("MIME base64url decoder", () => {
  it("decodes UTF-8 umlauts, euro sign, and nested multipart HTML", () => {
    const html = "<p>Total: 28,65\u00A0€\u00A0EUR — Bücher &amp; Café</p>";
    const encoded = encodeBase64Url(html);
    assert.equal(decodeBase64UrlUtf8(encoded), html);

    const decoded = decodeGmailMessage({
      id: "m-mime",
      internalDate: String(Date.UTC(2026, 11, 25)),
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "Subject", value: "Receipt for your PayPal payment" },
          { name: "From", value: "service@paypal.de" },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: encodeBase64Url("Plain fallback") } },
          { mimeType: "text/html", body: { data: encoded } },
        ],
      },
    });
    assert.equal(decoded.subject, "Receipt for your PayPal payment");
    assert.equal(decoded.internalDateIso, "2026-12-25");
    assert.equal(decoded.plainText, "Plain fallback");
    assert.equal(decoded.htmlText, html);
  });
});

describe("PayPal email template parser (T1-T7)", () => {
  it("parses T1 receipt with FX & split balance+bank debit line", () => {
    const res = parsePayPalEmail(
      makeEmail({
        messageId: "t1-fx",
        subject: "Receipt for Your Payment to Example Games Ltd",
        htmlText: `
          <html><head><style>.x{color:red;}</style></head><body>
          <table>
            <tr><td>Merchant</td><td>Example Games Ltd</td></tr>
            <tr><td>Transaction date</td><td>20 Dec 2026</td></tr>
            <tr><td>Total</td><td>77,95 £ GBP</td></tr>
            <tr><td>Paid Example Games Ltd with</td><td>PayPal balance 10,00 € EUR</td></tr>
            <tr><td>Paid Example Games Ltd with</td><td>Example Bank Checking ••0000 87,63\u00A0€\u00A0EUR</td></tr>
          </table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(res.violations.length, 0);
    assert.equal(res.entries.length, 1);
    assert.equal(res.entries[0].templateId, "T1_RECEIPT_TO_MERCHANT");
    assert.equal(res.entries[0].merchant, "Example Games Ltd");
    assert.equal(res.entries[0].amountCents, 8763);
    assert.equal(res.entries[0].effectiveDate, "2026-12-20");
  });

  it("emits FX_DEBIT_NEEDS_REVIEW for T1 non-EUR debit lacking EUR bank line", () => {
    const res = parsePayPalEmail(
      makeEmail({
        messageId: "t1-fx-missing",
        subject: "Receipt for Your Payment to Example Shop UK",
        htmlText: "<html><body><p>Transaction date | 20 Dec 2026</p><p>Total | 42,00 £ GBP</p></body></html>",
      }),
      TODAY,
    );
    assert.equal(res.entries.length, 0);
    assert.equal(res.violations[0].code, "FX_DEBIT_NEEDS_REVIEW");
  });

  it("parses T2 generic receipt with itemized table and NBSP", () => {
    const res = parsePayPalEmail(
      makeEmail({
        messageId: "t2-1",
        subject: "Receipt for your PayPal payment",
        htmlText: `
          <html><body>
          <table>
            <tr><td>Payment to</td><td>Example Bistro GmbH<br/>billing@example.com</td></tr>
            <tr><td>Date</td><td>25 December 2026</td></tr>
            <tr><td>Description</td><td>Unit price</td><td>Qty</td><td>Amount</td></tr>
            <tr><td>Pasta Bowl</td><td>11,95\u00A0€\u00A0EUR</td><td>1</td><td>11,95\u00A0€\u00A0EUR</td></tr>
            <tr><td>Garlic Bread</td><td>6,95\u00A0€\u00A0EUR</td><td>1</td><td>6,95\u00A0€\u00A0EUR</td></tr>
            <tr><td>Shipping and handling</td><td>0,00\u00A0€\u00A0EUR</td></tr>
            <tr><td>Amount you'll pay</td><td>18,90\u00A0€\u00A0EUR</td></tr>
          </table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(res.violations.length, 0);
    assert.equal(res.entries.length, 1);
    assert.equal(res.entries[0].templateId, "T2_RECEIPT_GENERIC");
    assert.equal(res.entries[0].merchant, "Example Bistro GmbH");
    assert.equal(res.entries[0].amountCents, 1890);
    assert.equal(res.entries[0].details, "Pasta Bowl, Garlic Bread");
  });

  it("parses T3 P2P payment with note", () => {
    const res = parsePayPalEmail(
      makeEmail({
        messageId: "t3-1",
        subject: "You sent a payment",
        htmlText: `
          <html><body>
          <p>You sent 10,00\u00A0€\u00A0EUR to Alex Example</p>
          <table>
            <tr><td>Transaction date</td><td>19 December 2026</td></tr>
            <tr><td>Paid with:</td><td>Example Bank</td><td>10,00\u00A0€\u00A0EUR</td></tr>
            <tr><td>Your note to Alex Example</td><td>lunch split</td></tr>
          </table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(res.violations.length, 0);
    assert.equal(res.entries[0].templateId, "T3_P2P_SENT");
    assert.equal(res.entries[0].merchant, "Alex Example");
    assert.equal(res.entries[0].amountCents, 1000);
    assert.equal(res.entries[0].details, "lunch split");
  });

  it("parses T4 order placed and dedupes against T1 instant receipt", () => {
    const t4 = parsePayPalEmail(
      makeEmail({
        messageId: "t4-1",
        subject: "Example Airport Parking...: 114,80\u00A0€\u00A0EUR",
        htmlText: "<html><body><p>You placed a 114,80\u00A0€\u00A0EUR order</p><p>Transaction date | 12 Dec 2026</p></body></html>",
      }),
      TODAY,
    );
    const t1 = parsePayPalEmail(
      makeEmail({
        messageId: "t1-parking",
        subject: "Receipt for Your Payment to Example Airport Parking GmbH",
        htmlText: "<html><body><p>Transaction date | 12 Dec 2026</p><p>Paid Example Airport Parking GmbH with Example Bank 114,80\u00A0€\u00A0EUR</p></body></html>",
      }),
      TODAY,
    );
    const deduped = deduplicatePayPalEntries([...t4.entries, ...t1.entries]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].templateId, "T1_RECEIPT_TO_MERCHANT");
  });

  it("parses T5a + T5b Pay in 30 days and dedupes across the paired family", () => {
    const t5a = parsePayPalEmail(
      makeEmail({
        messageId: "t5a-1",
        subject: "You'll pay in 30 days for your purchase at Example Office B.V.",
        htmlText: "<html><body><p>We'll debit 693,93\u00A0€\u00A0EUR from Example Bank on 2 January 2027.</p></body></html>",
      }),
      TODAY,
    );
    const t5b = parsePayPalEmail(
      makeEmail({
        messageId: "t5b-1",
        subject: "Your PayPal payment will be debited soon",
        htmlText: `
          <html><body>
          <p>Your payment of 693,93\u00A0€\u00A0EUR will be automatically debited from Example Bank on 2 January 2027.</p>
          <table><tr><td>Merchant</td><td>Example Office B.V.</td></tr><tr><td>Payment amount</td><td>693,93\u00A0€\u00A0EUR</td></tr></table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(t5a.entries[0].effectiveDate, "2027-01-02");
    assert.equal(t5b.entries[0].effectiveDate, "2027-01-02");
    const deduped = deduplicatePayPalEntries([...t5a.entries, ...t5b.entries]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].templateId, "T5A_PAY_IN_30_ORIGIN");
  });

  it("expands T6a Ratenzahlung schedule with German thousands and dedupes T6b reminder", () => {
    const t6a = parsePayPalEmail(
      makeEmail({
        messageId: "t6a-1",
        subject: "Welcome to PayPal Ratenzahlung",
        htmlText: `
          <html><body>
          <p>We've paid Example Bike GmbH on your behalf so you're able to spread your 1.399,00\u00A0€\u00A0EUR purchase into monthly payments.</p>
          <p>474,80\u00A0€\u00A0EUR on 26 September 2026<br/>
             474,80\u00A0€\u00A0EUR on 26 October 2026<br/>
             474,80\u00A0€\u00A0EUR on 26 November 2026</p>
          </body></html>`,
      }),
      TODAY,
    );
    const t6b = parsePayPalEmail(
      makeEmail({
        messageId: "t6b-1",
        subject: "Your PayPal Ratenzahlung payment will be debited soon",
        htmlText: `
          <html><body>
          <p>Your payment of 474,80\u00A0€\u00A0EUR will be automatically debited on 26 November 2026.</p>
          <table><tr><td>Merchant</td><td>Example Bike GmbH</td></tr></table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(t6a.entries.length, 3);
    assert.equal(t6a.entries[2].details, "Ratenzahlung 3/3");
    const deduped = deduplicatePayPalEntries([...t6a.entries, ...t6b.entries]);
    assert.equal(deduped.length, 3);
  });

  it("does NOT collapse two legitimate back-to-back identical T1 purchases", () => {
    const a = parsePayPalEmail(
      makeEmail({
        messageId: "dup-1",
        subject: "Receipt for Your Payment to Example Cafe",
        htmlText: "<html><body><p>Transaction date | 10 Dec 2026</p><p>Paid Example Cafe with Bank 4,50 € EUR</p></body></html>",
      }),
      TODAY,
    );
    const b = parsePayPalEmail(
      makeEmail({
        messageId: "dup-2",
        subject: "Receipt for Your Payment to Example Cafe",
        htmlText: "<html><body><p>Transaction date | 11 Dec 2026</p><p>Paid Example Cafe with Bank 4,50 € EUR</p></body></html>",
      }),
      TODAY,
    );
    const deduped = deduplicatePayPalEntries([...a.entries, ...b.entries]);
    assert.equal(deduped.length, 2);
  });

  it("handles T7 EUR refunds and fails loudly on FX refunds lacking EUR line", () => {
    const eur = parsePayPalEmail(
      makeEmail({
        messageId: "t7-eur",
        subject: "You have a refund from Example Bookshop",
        htmlText: "<html><body><p>Date | 15 Dec 2026</p><p>Refund amount | 24,50 € EUR</p></body></html>",
      }),
      TODAY,
    );
    assert.equal(eur.entries[0].amountCents, -2450);
    assert.equal(eur.entries[0].isRefund, true);

    const fx = parsePayPalEmail(
      makeEmail({
        messageId: "t7-fx",
        subject: "You have a refund from Example Bookshop UK",
        htmlText: "<html><body><p>Date | 15 Dec 2026</p><p>Refund amount | 19,99 £ GBP</p></body></html>",
      }),
      TODAY,
    );
    assert.equal(fx.entries.length, 0);
    assert.equal(fx.violations[0].code, "FX_REFUND_NEEDS_REVIEW");
  });

  it("cleanly ignores pre-contract and security notices and flags unknown subjects", () => {
    for (const subj of [
      "Your PayPal Bezahlung nach 30 Tagen transaction is almost ready",
      "Your PayPal Ratenzahlung is almost ready",
      "Login from a new device",
      "You’ve added another way to log in",
      "Your PayPal transaction has changed",
      "Bezahlung nach 30 Tagen: About your request",
      "You’ve got money",
      "More details on your shipment",
    ]) {
      const r = parsePayPalEmail(makeEmail({ subject: subj }), TODAY);
      assert.equal(r.ignored, true, `Expected ignored: ${subj}`);
      assert.equal(r.entries.length, 0);
      assert.equal(r.violations.length, 0);
    }

    const unknown = parsePayPalEmail(makeEmail({ messageId: "unk-1", subject: "Mystery PayPal Notice" }), TODAY);
    assert.equal(unknown.ignored, false);
    assert.equal(unknown.violations[0].code, "EMAIL_PARSE_FAILED");
  });

  it("handles multiline T1 FX bank-debit line and prefers full body Merchant over truncated subject", () => {
    const res = parsePayPalEmail(
      makeEmail({
        messageId: "t1-multiline",
        subject: "Receipt for Your Payment to Example Company Pre...",
        htmlText: `
          <html><body>
          <table>
            <tr><td>Merchant</td><td>Example Company Press Ltd</td></tr>
            <tr><td>Transaction date</td><td>02 Nov 2026</td></tr>
            <tr><td>Total</td><td>77,95 £ GBP</td></tr>
            <tr><td>Paid Example Company Press Ltd with</td></tr>
            <tr><td>Example Bank<br/>Checking ••0000<br/>97,63\u00A0€\u00A0EUR</td></tr>
          </table>
          </body></html>`,
      }),
      TODAY,
    );
    assert.equal(res.violations.length, 0);
    assert.equal(res.entries[0].merchant, "Example Company Press Ltd");
    assert.equal(res.entries[0].amountCents, 9763);
  });

  it("parses T5a en-dash variant and T7 'is on the way' refund with dedupe", () => {
    const t5aAlt = parsePayPalEmail(
      makeEmail({
        messageId: "t5a-alt",
        subject: "Your purchase at Example Tools GmbH – You'll pay in 30 days",
        htmlText: "<html><body><p>We'll debit 134,90\u00A0€\u00A0EUR from Example Bank on 25 November 2026.</p></body></html>",
      }),
      TODAY,
    );
    assert.equal(t5aAlt.violations.length, 0);
    assert.equal(t5aAlt.entries[0].templateId, "T5A_PAY_IN_30_ORIGIN");
    assert.equal(t5aAlt.entries[0].merchant, "Example Tools GmbH");
    assert.equal(t5aAlt.entries[0].amountCents, 13490);
    assert.equal(t5aAlt.entries[0].effectiveDate, "2026-11-25");

    const settled = parsePayPalEmail(
      makeEmail({
        messageId: "t7-settled",
        subject: "You have a refund from Example Shop",
        htmlText: "<html><body><p>Date | 12 Nov 2026</p><p>Refund amount | 44,20\u00A0€\u00A0EUR</p></body></html>",
      }),
      TODAY,
    );
    const pending = parsePayPalEmail(
      makeEmail({
        messageId: "t7-way",
        subject: "Your refund from Example Shop is  on the way",
        htmlText: "<html><body><p>Date | 10 Nov 2026</p><p>Refund amount | 44,20\u00A0€\u00A0EUR</p></body></html>",
      }),
      TODAY,
    );
    assert.equal(pending.violations.length, 0);
    assert.equal(pending.entries[0].amountCents, -4420);
    const deduped = deduplicatePayPalEntries([...settled.entries, ...pending.entries]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].messageId, "t7-settled");
  });
});
