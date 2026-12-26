/**
 * Top-level Apps Script entry points discovered by HtmlService and google.script.run.
 * All RPC handlers are strictly synchronous and return plain JSON (ISO date strings only).
 */

function doGet() {
  return HtmlService.createHtmlOutputFromFile("Index")
    .setTitle("PayPal → Lunch Money")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function getSettings() {
  return getPublicSettings_();
}

function saveSettings(input) {
  return saveSettings_(input || {});
}

function scanAndPreview(options) {
  var deps = createGasDeps_();
  var opts = options && typeof options === "object" ? options : {};
  var result = PaypalLmCore.runScanAndPreview(deps, {
    lookbackDays: opts.lookbackDays,
  });
  return JSON.parse(JSON.stringify(result));
}

function applyPlan(approvedUpdates) {
  if (!Array.isArray(approvedUpdates) || approvedUpdates.length === 0) {
    return {
      summary: "No updates selected.",
      appliedCount: 0,
      failedCount: 0,
      outcomes: [],
      violations: [],
    };
  }
  var deps = createGasDeps_();
  var result = PaypalLmCore.runApplyPlan(deps, approvedUpdates);
  return JSON.parse(JSON.stringify(result));
}
