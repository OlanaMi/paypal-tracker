import { formatCentsEur } from "./money.ts";
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_CHUNK_SIZE,
  type HttpClient,
  type LeafCategory,
  type MatchedCharge,
  type Violation,
} from "./types.ts";

export const GEMINI_INTERACTIONS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
export const GEMINI_API_REVISION = "2026-05-20";

interface InteractionsResponse {
  status?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
  error?: { message?: string };
}

export function extractModelOutputText(data: InteractionsResponse): string {
  const steps = data.steps ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type !== "model_output") continue;
    const textBlock = (step.content ?? []).find(
      (c) => c.type === "text" && typeof c.text === "string",
    );
    if (textBlock?.text) return textBlock.text;
  }
  throw new Error("Gemini Interactions response contained no model_output text block in steps.");
}

export function buildGeminiRequestBody(params: {
  model: string;
  categories: LeafCategory[];
  categoryHints: string;
  charges: MatchedCharge[];
}): Record<string, unknown> {
  const hintsBlock = params.categoryHints.trim()
    ? `\nUser category preferences / hints:\n${params.categoryHints.trim()}\n`
    : "";

  const systemInstruction =
    "You categorize PayPal bank transactions into the user's exact Lunch Money expense categories. " +
    "Return strictly one classification entry per input transaction with exact tx_id and a category_id from categories. " +
    "Do not invent category IDs, payees, or notes." +
    hintsBlock;

  const input = JSON.stringify({
    categories: params.categories.map((c) => ({
      id: c.id,
      group: c.group,
      name: c.name,
    })),
    transactions: params.charges.map((m) => ({
      tx_id: m.eligible.tx.id,
      amount_eur: formatCentsEur(m.eligible.amountCents),
      date: m.eligible.tx.date,
      is_refund: m.eligible.amountCents < 0,
      merchant: m.merchant,
      details: m.details,
    })),
  });

  // Omit large integer enum in schema to avoid 400 invalid_request; INV-5 enforces live membership client-side.
  const body: Record<string, unknown> = {
    model: params.model,
    system_instruction: systemInstruction,
    input,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          classifications: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tx_id: { type: "integer" },
                category_id: {
                  type: "integer",
                  description: "Must be one of the provided expense category IDs.",
                },
              },
              required: ["tx_id", "category_id"],
            },
          },
        },
        required: ["classifications"],
      },
    },
  };

  if (/gemini-3\.8/i.test(params.model)) {
    body.generation_config = { thinking_level: "low" };
  }

  return body;
}

export function classifyMatchedCharges(params: {
  http: HttpClient;
  apiKey: string;
  model?: string;
  categories: LeafCategory[];
  categoryHints: string;
  charges: MatchedCharge[];
}): { assignments: Map<number, LeafCategory>; violations: Violation[] } {
  const assignments = new Map<number, LeafCategory>();
  const violations: Violation[] = [];

  if (params.charges.length === 0) {
    return { assignments, violations };
  }

  const categoryById = new Map<number, LeafCategory>();
  for (const cat of params.categories) {
    if (!cat.is_income) categoryById.set(cat.id, cat);
  }
  if (categoryById.size === 0) {
    violations.push({
      id: "INVALID_CATEGORY_ID:NO_CATEGORIES",
      invariant: "INV-5",
      code: "INVALID_CATEGORY_ID",
      severity: "error",
      title: "No non-income leaf categories available",
      detail: "Lunch Money returned zero expense leaf categories.",
    });
    return { assignments, violations };
  }

  const model = params.model?.trim() || DEFAULT_GEMINI_MODEL;
  const expenseCategories = Array.from(categoryById.values());

  for (let start = 0; start < params.charges.length; start += GEMINI_CHUNK_SIZE) {
    const chunk = params.charges.slice(start, start + GEMINI_CHUNK_SIZE);
    const chunkIds = new Set(chunk.map((c) => c.eligible.tx.id));
    const chunkTag = `chunk_${Math.floor(start / GEMINI_CHUNK_SIZE) + 1}`;

    const body = buildGeminiRequestBody({
      model,
      categories: expenseCategories,
      categoryHints: params.categoryHints,
      charges: chunk,
    });

    const res = params.http.fetch({
      url: GEMINI_INTERACTIONS_ENDPOINT,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": params.apiKey,
        "Api-Revision": GEMINI_API_REVISION,
      },
      body: JSON.stringify(body),
    });

    if (res.status < 200 || res.status >= 300) {
      violations.push({
        id: `AI_STATUS_NOT_COMPLETED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_STATUS_NOT_COMPLETED",
        severity: "error",
        title: `Gemini request failed for ${chunkTag} (HTTP ${res.status})`,
        detail: res.bodyText || "Empty error response from Gemini Interactions API.",
      });
      continue;
    }

    let data: InteractionsResponse;
    try {
      data = JSON.parse(res.bodyText) as InteractionsResponse;
    } catch (err) {
      violations.push({
        id: `AI_BIJECTION_FAILED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_BIJECTION_FAILED",
        severity: "error",
        title: `Gemini returned invalid envelope JSON for ${chunkTag}`,
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (data.status !== "completed") {
      violations.push({
        id: `AI_STATUS_NOT_COMPLETED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_STATUS_NOT_COMPLETED",
        severity: "error",
        title: `Gemini interaction not completed (${String(data.status)})`,
        detail: data.error?.message ?? `Expected status="completed" for ${chunkTag}; rejected chunk.`,
      });
      continue;
    }

    let rawJson: string;
    let parsed: { classifications?: unknown };
    try {
      rawJson = extractModelOutputText(data);
      parsed = JSON.parse(rawJson) as { classifications?: unknown };
    } catch (err) {
      violations.push({
        id: `AI_BIJECTION_FAILED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_BIJECTION_FAILED",
        severity: "error",
        title: `Gemini output JSON parse failed for ${chunkTag}`,
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!Array.isArray(parsed.classifications)) {
      violations.push({
        id: `AI_BIJECTION_FAILED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_BIJECTION_FAILED",
        severity: "error",
        title: `Gemini JSON missing "classifications" array (${chunkTag})`,
        detail: "Rejected chunk without assigning categories.",
      });
      continue;
    }

    // Validate exact 1-to-1 bijection over tx_id before validating individual category_ids
    const seenIds = new Set<number>();
    const rows: Array<{ tx_id: number; category_id: number }> = [];
    let bijectionError: string | null = null;

    for (const row of parsed.classifications) {
      if (
        typeof row !== "object" ||
        row === null ||
        !Number.isInteger((row as { tx_id?: unknown }).tx_id) ||
        !Number.isInteger((row as { category_id?: unknown }).category_id)
      ) {
        bijectionError = `Malformed entry: ${JSON.stringify(row)}`;
        break;
      }
      const typed = row as { tx_id: number; category_id: number };
      if (!chunkIds.has(typed.tx_id)) {
        bijectionError = `Unexpected tx_id=${typed.tx_id} not in submitted chunk.`;
        break;
      }
      if (seenIds.has(typed.tx_id)) {
        bijectionError = `Duplicate tx_id=${typed.tx_id} in Gemini response.`;
        break;
      }
      seenIds.add(typed.tx_id);
      rows.push(typed);
    }

    if (!bijectionError && seenIds.size !== chunkIds.size) {
      const missing = Array.from(chunkIds).filter((id) => !seenIds.has(id));
      bijectionError = `Missing tx_id(s) in Gemini response: [${missing.join(", ")}].`;
    }

    if (bijectionError) {
      violations.push({
        id: `AI_BIJECTION_FAILED:${chunkTag}`,
        invariant: "INV-5",
        code: "AI_BIJECTION_FAILED",
        severity: "error",
        title: `Gemini tx_id bijection failed for ${chunkTag}`,
        detail: bijectionError,
      });
      continue;
    }

    for (const row of rows) {
      const cat = categoryById.get(row.category_id);
      if (!cat) {
        violations.push({
          id: `INVALID_CATEGORY_ID:${row.tx_id}`,
          invariant: "INV-5",
          code: "INVALID_CATEGORY_ID",
          severity: "error",
          title: `Invalid category_id ${row.category_id} returned for tx ${row.tx_id}`,
          detail: "Returned category_id is not in the live non-income leaf category set; tx left unreviewed.",
          txId: row.tx_id,
        });
        continue;
      }
      assignments.set(row.tx_id, cat);
    }
  }

  return { assignments, violations };
}
