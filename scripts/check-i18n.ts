import { resources, SUPPORTED_LOCALES } from "../packages/i18n/src/index";

function keys(resource: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(resource).flatMap(([key, value]) => {
    const path = prefix + key;
    if (typeof value === "string" && value.trim()) return [path];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return keys(value as Record<string, unknown>, path + ".");
    }
    throw new Error(`Invalid translation at ${path}`);
  });
}

const baseline = keys(resources.en.translation).sort();
if (baseline.length === 0) throw new Error("The English translation catalog is empty");
for (const locale of SUPPORTED_LOCALES) {
  const translated = keys(resources[locale].translation).sort();
  const missing = baseline.filter((key) => !translated.includes(key));
  const extra = translated.filter((key) => !baseline.includes(key));
  if (missing.length || extra.length) {
    throw new Error(`${locale} missing [${missing.join(", ")}], extra [${extra.join(", ")}]`);
  }
}
console.log(`Translation keys match across ${SUPPORTED_LOCALES.length} locales (${baseline.length} keys each).`);
