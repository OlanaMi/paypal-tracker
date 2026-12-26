import { build } from "esbuild";
import { cp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const distDir = resolve("dist");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

await build({
  entryPoints: ["src/core/index.ts"],
  outfile: "dist/Bundle.gs",
  bundle: true,
  format: "iife",
  globalName: "PaypalLmCore",
  target: "es2020",
  sourcemap: false,
  charset: "utf8",
});

await Promise.all([
  cp("src/gas/appsscript.json", "dist/appsscript.json"),
  cp("src/gas/Adapters.gs", "dist/Adapters.gs"),
  cp("src/gas/Code.gs", "dist/Code.gs"),
  cp("src/ui/Index.html", "dist/Index.html"),
]);

// Static INV-2 manifest and scope assertions
const manifestRaw = await readFile(join(distDir, "appsscript.json"), "utf8");
const manifest = JSON.parse(manifestRaw);
const scopes = Array.isArray(manifest.oauthScopes) ? manifest.oauthScopes : [];

if (!scopes.includes("https://www.googleapis.com/auth/gmail.readonly")) {
  throw new Error("INV-2 build check failed: appsscript.json missing gmail.readonly scope.");
}
if (scopes.includes("https://mail.google.com/")) {
  throw new Error("INV-2 build check failed: forbidden umbrella scope https://mail.google.com/ present.");
}
const advancedServices = manifest.dependencies?.enabledAdvancedServices ?? [];
const hasGmailV1 = advancedServices.some(
  (s) => s.userSymbol === "Gmail" && s.serviceId === "gmail" && s.version === "v1",
);
if (!hasGmailV1) {
  throw new Error("INV-2 build check failed: Gmail Advanced Service v1 is not enabled.");
}

const distFiles = await readdir(distDir);
for (const file of distFiles) {
  if (!file.endsWith(".gs") && !file.endsWith(".json") && !file.endsWith(".html")) continue;
  const content = await readFile(join(distDir, file), "utf8");
  if (/\bGmailApp\b/.test(content)) {
    throw new Error(`INV-2 build check failed: forbidden GmailApp reference in dist/${file}.`);
  }
  if (/https:\/\/mail\.google\.com\/?/.test(content)) {
    throw new Error(`INV-2 build check failed: forbidden mail.google.com scope string in dist/${file}.`);
  }
}

console.log("Built dist/ successfully (INV-2 static assertions passed).");
