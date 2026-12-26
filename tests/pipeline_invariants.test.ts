import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { buildGeminiRequestBody } from "../src/core/gemini.ts";
import {
  filterEligiblePayPalTxs,
  formatNotes,
  verifyPostWrite,
} from "../src/core/lunchmoney.ts";
import { buildGmailQueries, runApplyPlan, runScanAndPreview } from "../src/core/pipeline.ts";
import { redactText } from "../src/core/redact.ts";
import {
  MAX_NOTES_LENGTH,
  type HttpRequest,
  type HttpResponse,
  type LunchMoneyTransaction,
  type PipelineDeps,
  type PlannedUpdate,
} from "../src/core/types.ts";

function encodeBase64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("INV-1 eligibility & notes formatting", () => {
  it("filters structural/pending/auto-categorized txs and warns on manual notes, non-EUR, sub-cent", () => {
    const txs: LunchMoneyTransaction[] = [
      { id: 1, date: "2026-12-20", amount: "10.00", currency: "EUR", payee: "PayPal", status: "unreviewed" },
      { id: 2, date: "2026-12-20", amount: "10.00", currency: "eur", payee: "PayPal", status: "unreviewed", is_pending: true },
      { id: 3, date: "2026-12-20", amount: "10.00", currency: "eur", payee: "PayPal", status: "unreviewed", is_group_parent: true },
      { id: 4, date: "2026-12-20", amount: "10.00", currency: "eur", payee: "PayPal", status: "unreviewed", recurring_id: 99 },
      { id: 5, date: "2026-12-20", amount: "10.00", currency: "eur", payee: "PayPal", status: "unreviewed", notes: "auto-categorized: paypal" },
      { id: 6, date: "2026-12-20", amount: "10.00", currency: "eur", payee: "PayPal", status: "unreviewed", notes: "my manual note" },
      { id: 7, date: "2026-12-20", amount: "10.00", currency: "usd", payee: "PayPal", status: "unreviewed" },
      { id: 8, date: "2026-12-20", amount: "10.1234", currency: "eur", payee: "PayPal", status: "unreviewed" },
      {
        id: 9,
        date: "2026-12-20",
        amount: "10.00",
        currency: "eur",
        payee: "Generic Bank Payee",
        status: "unreviewed",
        plaid_metadata: { payment_meta: { payment_processor: "PayPal" } },
      },
    ];
    const { eligible, violations } = filterEligiblePayPalTxs(txs);
    assert.deepEqual(
      eligible.map((e) => e.tx.id),
      [1, 9],
    );
    assert.deepEqual(
      violations.map((v) => v.code).sort(),
      ["EXISTING_MANUAL_NOTES", "NON_EUR_SKIPPED", "SUBCENT_AMOUNT"],
    );
  });

  it("caps notes at 350 chars with trailing ellipsis", () => {
    assert.equal(formatNotes(""), "auto-categorized: paypal");
    const long = formatNotes("x".repeat(400));
    assert.equal(long.length, MAX_NOTES_LENGTH);
    assert.ok(long.startsWith("auto-categorized: paypal - "));
    assert.ok(long.endsWith("…"));
  });
});

describe("INV-2 static manifest & query contract", () => {
  it("enforces gmail.readonly, Gmail Advanced Service v1, no GmailApp, and UTC epoch/26m queries", () => {
    const manifest = JSON.parse(readFileSync(resolve("src/gas/appsscript.json"), "utf8"));
    assert.ok(manifest.oauthScopes.includes("https://www.googleapis.com/auth/gmail.readonly"));
    assert.ok(!manifest.oauthScopes.includes("https://mail.google.com/"));
    assert.ok(
      manifest.dependencies.enabledAdvancedServices.some(
        (s: { userSymbol: string; serviceId: string; version: string }) =>
          s.userSymbol === "Gmail" && s.serviceId === "gmail" && s.version === "v1",
      ),
    );
    const adapters = readFileSync(resolve("src/gas/Adapters.gs"), "utf8");
    assert.doesNotMatch(adapters, /\bGmailApp\b/);

    const queries = buildGmailQueries("2026-12-20");
    assert.equal(queries.length, 2);
    assert.match(queries[0].query, /^in:all from:service@paypal\.de after:\d+$/);
    assert.match(queries[1].query, /in:all.*Welcome to PayPal Ratenzahlung.*newer_than:26m/);
  });
});

describe("Gemini payload & redaction", () => {
  it("nests thinking_level for gemini-3.8* and returns classifications-only schema", () => {
    const body = buildGeminiRequestBody({
      model: "gemini-3.8-flash",
      categories: [{ id: 1, name: "Gaming", group: "Fun", is_income: false }],
      categoryHints: "",
      charges: [],
    });
    assert.deepEqual(body.generation_config, { thinking_level: "low" });
    const schema = (body.response_format as { schema: { properties: { classifications: { items: { required: string[] } } } } }).schema;
    assert.deepEqual(schema.properties.classifications.items.required, ["tx_id", "category_id"]);
  });

  it("redacts IBANs, emails, bearer tokens, and API keys", () => {
    const out = redactText(
      "IBAN DE12345678901234567890 user@example.com Bearer supersecret12345 mykey-value-999",
      ["mykey-value-999"],
    );
    assert.doesNotMatch(out, /DE1234567890/);
    assert.doesNotMatch(out, /user@example\.com/);
    assert.doesNotMatch(out, /supersecret12345/);
    assert.doesNotMatch(out, /mykey-value-999/);
  });
});

describe("End-to-end scan, INV-5, and INV-6 apply", () => {
  it("paginates with offset+=page.length, validates Gemini status & bijection, enforces TOCTOU & rule check", () => {
    const requests: HttpRequest[] = [];
    let lockAcquired = true;
    const putResponses = new Map<number, HttpResponse>();
    const preGetStatus = new Map<number, LunchMoneyTransaction>();

    const tx1: LunchMoneyTransaction = {
      id: 101,
      date: "2026-12-20",
      amount: "28.6500",
      currency: "eur",
      payee: "PayPal",
      original_name: "PayPal (Europe) S.a r.l. - 1 PP.8500.PP . PayPal (Europe) S.a r.l. et Cie, SCA, Ihr Einkauf bei PayPal (Europe) S.a r.l. et Cie, SCA - IBAN: DE00000000000000000000",
      status: "unreviewed",
      updated_at: "2026-12-20T10:00:00Z",
    };

    const deps: PipelineDeps = {
      now: () => new Date("2026-12-26T12:00:00+01:00"),
      settings: {
        lmToken: "lm_test_token_123456",
        geminiApiKey: "AIzaTestKey12345678901234567890",
        geminiModel: "gemini-3.5-flash-lite",
        lookbackDays: 45,
        categoryHints: "",
      },
      lock: {
        tryLock: () => lockAcquired,
        releaseLock: () => {},
      },
      gmail: {
        listMessageIds: (q) => ({
          ids: q.includes("Ratenzahlung") ? [] : ["m-101"],
          capped: false,
        }),
        getMessages: () => [
          {
            id: "m-101",
            internalDate: String(Date.UTC(2026, 11, 20)),
            payload: {
              mimeType: "text/html",
              headers: [
                { name: "Subject", value: "Receipt for Your Payment to Example Games GmbH" },
                { name: "From", value: "service@paypal.de" },
              ],
              body: {
                data: encodeBase64Url(
                  "<html><body><p>Transaction date | 20 Dec 2026</p><p>Paid Example Games GmbH with Bank 28,65\u00A0€\u00A0EUR</p></body></html>",
                ),
              },
            },
          },
        ],
      },
      http: {
        fetch: (req) => {
          requests.push(req);
          if (req.url.includes("/v2/transactions?")) {
            if (req.url.includes("offset=0")) {
              return { status: 200, bodyText: JSON.stringify({ transactions: [tx1], has_more: true }) };
            }
            assert.match(req.url, /offset=1\b/);
            return { status: 200, bodyText: JSON.stringify({ transactions: [], has_more: false }) };
          }
          if (req.url.includes("/v2/categories")) {
            return {
              status: 200,
              bodyText: JSON.stringify({
                categories: [
                  { id: 1, name: "Fun", is_group: true, children: [{ id: 10, name: "Gaming", is_income: false }] },
                  { id: 20, name: "Salary", is_income: true },
                ],
              }),
            };
          }
          if (req.url.includes("generativelanguage.googleapis.com")) {
            return {
              status: 200,
              bodyText: JSON.stringify({
                status: "completed",
                steps: [
                  {
                    type: "model_output",
                    content: [{ type: "text", text: JSON.stringify({ classifications: [{ tx_id: 101, category_id: 10 }] }) }],
                  },
                ],
              }),
            };
          }
          if (req.url.endsWith("/v2/transactions/101") && req.method === "GET") {
            return { status: 200, bodyText: JSON.stringify(preGetStatus.get(101) ?? tx1) };
          }
          if (req.url.endsWith("/v2/transactions/101") && req.method === "PUT") {
            return putResponses.get(101)!;
          }
          throw new Error(`Unexpected request: ${req.method} ${req.url}`);
        },
      },
    };

    const preview = runScanAndPreview(deps);
    assert.equal(preview.violations.length, 0);
    assert.equal(preview.plannedUpdates.length, 1);
    assert.equal(preview.plannedUpdates[0].payee, "Example Games GmbH");
    assert.equal(preview.plannedUpdates[0].categoryId, 10);
    assert.equal(preview.plannedUpdates[0].notes, "auto-categorized: paypal");

    // Successful apply with normalized whitespace tolerance
    putResponses.set(101, {
      status: 200,
      bodyText: JSON.stringify({
        ...tx1,
        payee: "  Example Games GmbH  ",
        category_id: 10,
        status: "reviewed",
        notes: "auto-categorized:  paypal",
      }),
    });
    const applied = runApplyPlan(deps, preview.plannedUpdates);
    assert.equal(applied.appliedCount, 1);
    assert.equal(applied.failedCount, 0);

    // INV-6 TOCTOU stale detection
    preGetStatus.set(101, { ...tx1, updated_at: "2026-12-26T11:59:59Z" });
    const stale = runApplyPlan(deps, preview.plannedUpdates);
    assert.equal(stale.violations[0].code, "LM_TOCTOU_STALE");

    // INV-6 rule clobber check
    const u: PlannedUpdate = preview.plannedUpdates[0];
    assert.equal(
      verifyPostWrite(u, { ...tx1, payee: u.payee, category_id: 999, status: "reviewed", notes: u.notes })?.code,
      "LM_RULE_CLOBBERED",
    );

    // INV-6 lock timeout
    lockAcquired = false;
    const locked = runApplyPlan(deps, preview.plannedUpdates);
    assert.equal(locked.violations[0].code, "LM_LOCK_TIMEOUT");
  });

  it("rejects Gemini non-completed status (INV-5)", () => {
    const deps: PipelineDeps = {
      now: () => new Date("2026-12-26T12:00:00+01:00"),
      settings: {
        lmToken: "tok_123456",
        geminiApiKey: "key_123456",
        geminiModel: "gemini-3.5-flash-lite",
        lookbackDays: 45,
        categoryHints: "",
      },
      lock: { tryLock: () => true, releaseLock: () => {} },
      gmail: { listMessageIds: () => ({ ids: [], capped: false }), getMessages: () => [] },
      http: {
        fetch: (req) => {
          if (req.url.includes("/v2/transactions?")) {
            return {
              status: 200,
              bodyText: JSON.stringify({
                transactions: [
                  {
                    id: 202,
                    date: "2026-12-20",
                    amount: "12.00",
                    currency: "eur",
                    payee: "PayPal",
                    original_name: "PayPal - Ihr Einkauf bei Example Bookshop",
                    status: "unreviewed",
                  },
                ],
                has_more: false,
              }),
            };
          }
          if (req.url.includes("/v2/categories")) {
            return { status: 200, bodyText: JSON.stringify({ categories: [{ id: 10, name: "Books", is_income: false }] }) };
          }
          return { status: 200, bodyText: JSON.stringify({ status: "incomplete" }) };
        },
      },
    };
    const res = runScanAndPreview(deps);
    assert.equal(res.plannedUpdates.length, 0);
    assert.equal(res.violations[0].code, "AI_STATUS_NOT_COMPLETED");
  });
});
