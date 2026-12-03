import { lookup } from "node:dns/promises";
import { composeMime } from "@openagentinbox/mail-engine";
import { createOutboundProvider } from "@openagentinbox/providers";
import { z } from "zod";

const senderConfig = z.object({
  AUTH_MAIL_FROM: z.email(),
  AUTH_SMTP_HOST: z.string().trim().min(1),
  AUTH_SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  AUTH_SMTP_TLS: z.enum(["implicit", "starttls"]).default("starttls"),
  AUTH_SMTP_USERNAME: z.string().optional(),
  AUTH_SMTP_PASSWORD: z.string().optional(),
}).refine((env) => Boolean(env.AUTH_SMTP_USERNAME) === Boolean(env.AUTH_SMTP_PASSWORD));

export async function sendOrganizationInvitationMail(
  message: { to: string; subject: string; text: string; invitationId: string },
  env = process.env,
): Promise<"sent" | "failed" | "unavailable"> {
  const config = senderConfig.safeParse(env).data;
  if (!config) return "unavailable";

  try {
    const from = config.AUTH_MAIL_FROM;
    const provider = createOutboundProvider("smtp", {
      host: config.AUTH_SMTP_HOST, port: String(config.AUTH_SMTP_PORT), tls: config.AUTH_SMTP_TLS,
      username: config.AUTH_SMTP_USERNAME, password: config.AUTH_SMTP_PASSWORD,
    }, {
      // Only the instance operator controls this host. Allow a private relay and pin the connection to its resolved IP.
      mailConnection: { resolveAddress: async (host) => (await lookup(host)).address },
    });
    const { to, subject, text, invitationId } = message;
    const raw = composeMime({ from: { address: from }, to: [{ address: to }], subject, text });
    const result = await provider.send({ from, to: [to], subject, text, raw, idempotencyKey: invitationId });
    return result.accepted?.includes(to) ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
