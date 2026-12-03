import { resources, SUPPORTED_LOCALES } from "../packages/i18n/src/index";

type LeafEntry = { path: string; values: string[] };

function collectLeaves(resource: Record<string, unknown>, prefix = ""): LeafEntry[] {
  return Object.entries(resource).flatMap(([key, value]) => {
    const path = prefix + key;
    if (typeof value === "string" && value.trim()) {
      return [{ path, values: [value] }];
    }
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim())) {
      return [{ path, values: value as string[] }];
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return collectLeaves(value as Record<string, unknown>, path + ".");
    }
    throw new Error(`Invalid translation at ${path}`);
  });
}

function placeholders(text: string): string[] {
  const matches = text.match(/\{\{\s*[\w.-]+\s*\}\}/g) ?? [];
  return [...new Set(matches.map((m) => m.replace(/\s+/g, "")))].sort();
}

const baseline = new Map(collectLeaves(resources.en.translation).map((entry) => [entry.path, entry.values]));
if (baseline.size === 0) throw new Error("The English translation catalog is empty");

for (const locale of SUPPORTED_LOCALES) {
  const entries = new Map(collectLeaves(resources[locale].translation).map((entry) => [entry.path, entry.values]));
  const missing = [...baseline.keys()].filter((key) => !entries.has(key));
  const extra = [...entries.keys()].filter((key) => !baseline.has(key));
  if (missing.length || extra.length) {
    throw new Error(`${locale} missing [${missing.join(", ")}], extra [${extra.join(", ")}]`);
  }
  for (const [key, baseValues] of baseline.entries()) {
    const locValues = entries.get(key)!;
    if (baseValues.length !== locValues.length) {
      throw new Error(`${locale} array length mismatch at ${key}: expected ${baseValues.length}, got ${locValues.length}`);
    }
    for (let i = 0; i < baseValues.length; i++) {
      const expectedVars = placeholders(baseValues[i]!).join(",");
      const actualVars = placeholders(locValues[i]!).join(",");
      if (expectedVars !== actualVars) {
        throw new Error(`${locale} interpolation mismatch at ${key}[${i}]: expected [${expectedVars}], got [${actualVars}]`);
      }
    }
  }
}

console.log(`Translation keys & interpolations match across ${SUPPORTED_LOCALES.length} locales (${baseline.size} keys each).`);
