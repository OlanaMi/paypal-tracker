# paypal-lm-gas

On-demand Google Apps Script Private Web App that reconciles Deutsche Bank SEPA PayPal charges in **Lunch Money API v2** against **read-only Gmail** receipts (`service@paypal.de`, including Pay-in-30 and *PayPal Ratenzahlung* installments).

## Behavior
- Strictly **on-demand** (`Scan & Preview` → `Apply N Updates`). Zero background triggers.
- Strictly **read-only Gmail** via the **Gmail Advanced Service** (`gmail.readonly`, `in:all` — includes archived mail, excludes Spam/Trash). Zero labeling, archiving, or trashing.
- Overrides **`payee`** to the deterministic merchant name (max 140 chars).
- Sets **`notes`** to `auto-categorized: paypal - <details>` (or `auto-categorized: paypal`), capped at 350 chars with `…`.
- Uses **Gemini Interactions API** (`gemini-3.5-flash-lite` default) strictly for `{ tx_id, category_id }` leaf-category classification.
- Skips & warns on unreviewed transactions that already have non-empty manual `notes`.
- Guards writes with `LockService.getUserLock()`, pre-`PUT` TOCTOU re-fetch, and `INV-6` post-write assertions.

## Development (Node 24)
```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

Pure TypeScript modules live under `src/core/` (zero GAS globals). `build.mjs` bundles them via `esbuild` into `dist/Bundle.gs` (IIFE `PaypalLmCore`) alongside `Adapters.gs`, `Code.gs`, `Index.html`, and `appsscript.json`, and enforces static `INV-2` manifest/code checks.

## Deployment (`clasp`)
1. Toggle **Google Apps Script API → On** at https://script.google.com/home/usersettings.
2. `npx.cmd @google/clasp login`
3. `npx.cmd @google/clasp create --type webapp --title "paypal-lm-gas" --rootDir dist` (or create `.clasp.json` pointing to an existing script with `"rootDir": "dist"`).
4. `npm.cmd run build` then `npx.cmd @google/clasp push`.
5. Open the Apps Script project (`npx.cmd @google/clasp open-script`) → **Deploy → New deployment → Web app** (`Execute as: Me`, `Who has access: Only myself`).
   - Subsequent updates require **Deploy → Manage deployments → New version** (saving code only updates Head `/dev`).
   - In multi-account browsers where the deploying account is not `authuser=0`, open via a dedicated Chrome profile or append `?authuser=<n>`.
6. Open the Web App → **Settings** → set `LM_TOKEN` and `GEMINI_API_KEY` (stored in `PropertiesService.getUserProperties()`).
7. Run **Scan & Preview** (read-only), verify matches and violations, then click **Apply N Updates**.

## Privacy
Do not commit `.clasp.json`, API tokens, or real email dumps. All fixtures in `tests/` are synthetic.
