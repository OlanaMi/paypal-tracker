import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractTier0Merchant } from "../src/core/lunchmoney.ts";
import { matchTransactions } from "../src/core/matcher.ts";
import { type EligibleTx, type ParsedPayPalEntry } from "../src/core/types.ts";

function makeTx(
  id: number,
  date: string,
  amountCents: number,
  originalName: string,
): EligibleTx {
  const { tier0Merchant, isMaskedDescriptor } = extractTier0Merchant(originalName);
  return {
    tx: {
      id,
      date,
      amount: (amountCents / 100).toFixed(4),
      currency: "eur",
      payee: "PayPal",
      original_name: originalName,
      status: "unreviewed",
    },
    amountCents,
    tier0Merchant,
    isMaskedDescriptor,
  };
}

function makeEntry(
  entryId: string,
  effectiveDate: string,
  amountCents: number,
  merchant: string,
  details = "",
  family: ParsedPayPalEntry["family"] = "instant",
): ParsedPayPalEntry {
  return {
    entryId,
    messageId: entryId,
    templateId: family === "ratenzahlung" ? "T6A_RATENZAHLUNG_WELCOME" : "T1_RECEIPT_TO_MERCHANT",
    family,
    merchant,
    normalizedMerchant: merchant.toLowerCase(),
    amountCents,
    effectiveDate,
    details,
    isRefund: amountCents < 0,
    hasRichDetails: details.length > 0,
    sourcePriority: 30,
  };
}

const MASKED = "PayPal (Europe) S.a r.l. et Cie, S. C.A. - 111 PP.8500.PP . PayPal (Europe) S.a r.l. et Cie, SCA, Ihr Einkauf bei PayPal (Europe) S.a r.l. et Cie, SCA - IBAN: DE00000000000000000000";

describe("matcher Tier 0 and Tier 1 MRV", () => {
  it("matches masked tx inside [-2, +6] window and negative refunds", () => {
    const txs = [
      makeTx(1, "2026-11-27", 47480, MASKED),
      makeTx(2, "2026-12-16", -2450, MASKED),
    ];
    const entries = [
      makeEntry("e1", "2026-11-26", 47480, "Example Bike GmbH", "Ratenzahlung 3/3", "ratenzahlung"),
      makeEntry("e2", "2026-12-15", -2450, "Example Bookshop", "refund", "refund"),
    ];
    const { matched, violations } = matchTransactions(txs, entries);
    assert.equal(violations.length, 0);
    assert.equal(matched.length, 2);
    assert.equal(matched[0].payee, "Example Bike GmbH");
    assert.equal(matched[0].notes, "auto-categorized: paypal - Ratenzahlung 3/3");
    assert.equal(matched[1].payee, "Example Bookshop");
    assert.equal(matched[1].notes, "auto-categorized: paypal - refund");
  });

  it("uses MRV ordering so multi-candidate tx does not steal unique match", () => {
    // txA has only 1 valid candidate (e1, delta +2d); txB has 2 candidates (e1 delta 0d, e2 delta +1d).
    // Naive |deltaDays| sort lets txB steal e1, stranding txA. MRV processes txA first.
    const txs = [
      makeTx(10, "2026-12-12", 1500, MASKED), // only e1 (2026-12-10, +2d); e2 (2026-12-05, +7d) is out of window
      makeTx(11, "2026-12-10", 1500, MASKED), // both e1 (0d) and e2 (+5d)
    ];
    const entries = [
      makeEntry("e1", "2026-12-10", 1500, "Example Cafe", "coffee"),
      makeEntry("e2", "2026-12-05", 1500, "Example Cafe", "coffee"),
    ];
    const { matched, violations } = matchTransactions(txs, entries);
    assert.equal(violations.length, 0);
    assert.equal(matched.length, 2);
    const byId = new Map(matched.map((m) => [m.eligible.tx.id, m.matchedEntryId]));
    assert.equal(byId.get(10), "e1");
    assert.equal(byId.get(11), "e2");
  });

  it("emits AMBIGUOUS_RECEIPT_MATCH for masked tx matching distinct merchants", () => {
    const txs = [makeTx(20, "2026-12-10", 2000, MASKED)];
    const entries = [
      makeEntry("e1", "2026-12-10", 2000, "Merchant A"),
      makeEntry("e2", "2026-12-09", 2000, "Merchant B"),
    ];
    const { matched, violations } = matchTransactions(txs, entries);
    assert.equal(matched.length, 0);
    assert.equal(violations[0].code, "AMBIGUOUS_RECEIPT_MATCH");
  });

  it("emits MISSING_PAYPAL_RECEIPT with out-of-window Ratenzahlung hint", () => {
    const txs = [makeTx(21, "2026-12-10", 47480, MASKED)];
    const entries = [
      makeEntry("e-rz", "2026-12-26", 47480, "Example Bike GmbH", "Ratenzahlung 3/3", "ratenzahlung"),
    ];
    const { matched, violations } = matchTransactions(txs, entries);
    assert.equal(matched.length, 0);
    assert.equal(violations[0].code, "MISSING_PAYPAL_RECEIPT");
    assert.match(violations[0].detail, /early payoff|shifted date/i);
  });

  it("prefers full email merchant over truncated Tier 0 descriptor and drops details on ambiguity", () => {
    const truncated = "PayPal (Europe) S.a r.l. - 123 PP.8500.PP . Example, Ihr Einkauf bei Example Long Merchant - IBAN: DE00000000000000000000";
    const txs = [makeTx(30, "2026-12-10", 5000, truncated)];
    const enriched = matchTransactions(txs, [
      makeEntry("e-long", "2026-12-10", 5000, "Example Long Merchant GmbH & Co. KG", "Order item"),
    ]);
    assert.equal(enriched.matched[0].matchTier, "tier0_enriched");
    assert.equal(enriched.matched[0].payee, "Example Long Merchant GmbH & Co. KG");
    assert.equal(enriched.matched[0].notes, "auto-categorized: paypal - Order item");

    const ambig = matchTransactions(txs, [
      makeEntry("e-a", "2026-12-10", 5000, "Merchant A", "Item A"),
      makeEntry("e-b", "2026-12-10", 5000, "Merchant B", "Item B"),
    ]);
    assert.equal(ambig.violations.length, 0);
    assert.equal(ambig.matched[0].matchTier, "tier0_bank");
    assert.equal(ambig.matched[0].payee, "Example Long Merchant");
    assert.equal(ambig.matched[0].notes, "auto-categorized: paypal");
  });

  it("handles empty P2P Ihr Einkauf bei and Plaid-normalized non-PayPal original_name", () => {
    const emptyP2p = extractTier0Merchant(
      "PayPal Europe S.a.r.l. et Cie S.C.A - 1054799564918/PP.8500.PP/. , Ihr Einkauf bei - IBAN: LU00000000000000000000",
    );
    assert.deepEqual(emptyP2p, { tier0Merchant: null, isMaskedDescriptor: true });

    const normalizedAirline = extractTier0Merchant("Example Airlines");
    assert.deepEqual(normalizedAirline, { tier0Merchant: "Example Airlines", isMaskedDescriptor: false });
  });
});
