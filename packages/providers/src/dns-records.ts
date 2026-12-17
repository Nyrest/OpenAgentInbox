export const normalizeDnsHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");
export const joinTxtAnswers = (answers: string[][]) => answers.map(chunks => chunks.join(""));
export const isSpf = (value: string) => /^v=spf1(?:\s|$)/i.test(value.trim().replace(/^"|"$/g, ""));
export const isDmarc = (value: string) => /^v=DMARC1(?:\s*;|\s*$)/i.test(value.trim().replace(/^"|"$/g, ""));

type ExpectedRecord = { type: string; name: string; value: string; priority?: number };
type Answers = { mx?: { exchange: string; priority: number }[]; cname?: string[]; txt?: string[] };

/** Each TXT answer has already had its own character strings joined. Some Bun resolvers
 * instead expose the 255-byte chunks of one long TXT record as consecutive answers. */
function matchesTxt(expected: string, answers: string[], normalize: (value: string) => string) {
  const wanted = normalize(expected);
  if (answers.some(answer => normalize(answer) === wanted)) return true;
  for (let start = 0; start < answers.length - 1; start++) {
    let candidate = answers[start]!;
    for (let i = start; i + 1 < answers.length && Buffer.byteLength(answers[i]!) === 255; i++) {
      candidate += answers[i + 1]!;
      const joined = normalize(candidate);
      if (joined === wanted) return true;
      if (!wanted.startsWith(joined)) break;
    }
  }
  return false;
}

/** Match one requirement against answers at its owner name. DKIM key bytes are case-sensitive. */
export function matchesDnsRecord(record: ExpectedRecord, answers: Answers): boolean {
  const { type, value, name } = record;
  if (type === "MX") {
    const wanted = normalizeDnsHost(value);
    return !!answers.mx?.some(row => normalizeDnsHost(row.exchange) === wanted && row.priority === (record.priority ?? 10));
  }
  if (type === "CNAME") return !!answers.cname?.some(target => normalizeDnsHost(target) === normalizeDnsHost(value));
  if (type !== "TXT") return false;
  const txt = answers.txt ?? [];
  if (name.startsWith("_openagentinbox.")) return txt.includes(value);
  if (isSpf(value)) {
    // Multiple SPF records at one owner are invalid even when one matches.
    if (txt.filter(isSpf).length !== 1) return false;
    return matchesTxt(value, txt, text => text.trim().replace(/^"|"$/g, "").replace(/\s+/g, " ").toLowerCase());
  }
  if (name.startsWith("_dmarc.")) {
    return matchesTxt(value, txt, text => text.trim().toLowerCase().replace(/\s*([;=])\s*/g, "$1").replace(/;+$/, ""));
  }
  if (name.includes("._domainkey.")) {
    return matchesTxt(value, txt, text => text.replace(/["\s]/g, "").replace(/;+$/, ""));
  }
  return matchesTxt(value, txt, text => text.trim());
}
