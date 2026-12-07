import { composeMime } from "@openagentinbox/mail-engine";
import { createOutboundProvider, type ProviderFetch } from "@openagentinbox/providers";
import { NotFoundError } from "@openagentinbox/shared";
import { z } from "zod";
import type { ProviderService } from "./provider-service";

export type SystemMail = { to: string; subject: string; text: string; idempotencyKey: string };

export async function sendSystemMail(
  providers: Pick<ProviderService, "getPlatformSendingConnection">,
  { to, subject, text, idempotencyKey }: SystemMail,
  { env = process.env, fetch }: { env?: Record<string, string | undefined>; fetch?: ProviderFetch } = {},
): Promise<"sent" | "failed" | "unavailable"> {
  const from = z.email().safeParse(env.AUTH_MAIL_FROM).data;
  if (!from) {
    console.info(JSON.stringify({ event: "system_mail_skipped", reason: "sender_unconfigured" }));
    return "unavailable";
  }

  try {
    const { driver, fields } = await providers.getPlatformSendingConnection();
    const provider = createOutboundProvider(driver, fields, { fetch });
    const raw = composeMime({ from: { address: from }, to: [{ address: to }], subject, text });
    const result = await provider.send({ from, to: [to], subject, text, raw, idempotencyKey });
    if (result.accepted?.includes(to)) return "sent";
    console.info(JSON.stringify({ event: "system_mail_skipped", reason: "provider_rejected" }));
  } catch (error) {
    if (error instanceof NotFoundError) {
      console.info(JSON.stringify({ event: "system_mail_skipped", reason: "setup_sender_unavailable" }));
      return "unavailable";
    }
    console.info(JSON.stringify({ event: "system_mail_skipped", reason: "send_failed" }));
  }
  return "failed";
}
