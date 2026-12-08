import { expect, test } from "bun:test";
import { ProviderError } from "@openagentinbox/providers";
import { vendorMessage } from "../src/vendor-message";

test.each([
  ["AWS secret", "Ab+/".repeat(10)],
  ["padded 40-character base64 secret", "Z".repeat(38) + "=="],
  ["AWS access key", "AKIA0123456789ABCDEF"],
  ["AWS temporary access key", "ASIA0123456789ABCDEF"],
  ["Resend API key", "re_abc123_Example"],
  ["webhook secret", "whsec_abcd+/1234=="],
  ["Bearer token", "bEaReR eyJhbGci.ab.cd-E_f"],
  ["Cloudflare API token", "Zy-_".repeat(10)],
])("redacts every occurrence of a %s in a vendor error", (_, token) => {
  const error = new ProviderError(`Rejected '${token}', repeated '${token}'`, "permanent");
  expect(vendorMessage(error)).toBe("Rejected '[redacted]', repeated '[redacted]'");
});

test("redacts connection secrets literally before limiting the message to 300 characters", () => {
  const secret = "nonstandard.secret$1";
  const prefix = " ".repeat(292);
  const error = new ProviderError(prefix + secret + " trailing details", "permanent");
  expect(vendorMessage(error, [secret])).toBe((prefix + "[redacted] trailing details").slice(0, 300));
});
