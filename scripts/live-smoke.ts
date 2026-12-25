// Opt-in only. Copy .env.live.example to .env.live and run bun scripts/live-smoke.ts.
// This sends one real message per configured provider. No credentials are read from the application DB.
import { parseEnv } from "node:util";
import { composeMimeBytes } from "../packages/mail-engine/src/mime";
import { createOutboundProvider, ProviderError, type ProviderDriver, type ProviderFields } from "../packages/providers/src";

const file = Bun.file(new URL("../.env.live", import.meta.url));
if (!(await file.exists())) {
  console.error("Copy .env.live.example to .env.live and fill in the providers to test.");
  process.exit(1);
}
const env = parseEnv(await file.text());
const configs: { driver: ProviderDriver; fields: ProviderFields; required: string[] }[] = [
  { driver: "cloudflare", fields: { accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN },
    required: ["accountId", "apiToken"] },
  { driver: "resend", fields: { apiKey: env.RESEND_API_KEY }, required: ["apiKey"] },
  { driver: "ses", fields: { region: env.SES_REGION, accessKeyId: env.SES_ACCESS_KEY_ID, secretAccessKey: env.SES_SECRET_ACCESS_KEY,
    sessionToken: env.SES_SESSION_TOKEN || undefined, configurationSet: env.SES_CONFIGURATION_SET || undefined },
    required: ["region", "accessKeyId", "secretAccessKey"] },
];

const secrets = Object.entries(env).filter(([key, value]) => value && /TOKEN|KEY/.test(key)).map(([, value]) => value!);
const safeId = (id: string) => /^[\w@.<>:+/-]{1,512}$/.test(id) && !secrets.some(secret => id.includes(secret)) ? id : "[redacted]";
let attempted = 0;
for (const { driver, fields, required } of configs) {
  const from = env[driver.toUpperCase() + "_FROM"];
  const to = env[driver.toUpperCase() + "_TO"] || env.RECEIVING_INBOX;
  if (!from && !Object.values(fields).some(Boolean)) continue;
  if (!from || !to || !required.every(key => fields[key]) || ![from, to].every(value => /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(value))) {
    console.error(driver, "Skipped. Check credentials and specify single sender and recipient addresses.");
    process.exitCode = 1;
    continue;
  }
  attempted++;
  const run = crypto.randomUUID();
  const subject = "OpenAgentInbox smoke " + run;
  console.log(driver, subject);
  try {
    const provider = createOutboundProvider(driver, fields);
    const raw = await composeMimeBytes({ from: { address: from }, to: [{ address: to }], subject, text: subject });
    const result = await provider.send({
      from, to: [to], subject, text: subject, raw: { size: raw.byteLength, open: () => raw }, idempotencyKey: run,
    });
    const outcome = result.events?.find(event => event.recipients.length)?.status
      ?? (result.rejected?.length ? "rejected" : result.accepted?.length ? "accepted" : "unknown");
    console.log(driver, safeId(result.messageId), outcome);
    if (!["accepted", "delivered"].includes(outcome)) process.exitCode = 1;
    if (env.RECEIVING_INBOX && to === env.RECEIVING_INBOX) {
      console.log("Open the receiving inbox in OpenAgentInbox and search for the subject above to confirm receipt.");
    }
  } catch (error) {
    console.error(driver, error instanceof ProviderError ? error.outcome + " " + safeId(error.responseCode ?? "unknown") : "send failed");
    process.exitCode = 1;
  }
}
if (!attempted) {
  console.error("No provider fully configured in .env.live.");
  process.exitCode = 1;
}
