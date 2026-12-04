import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { nodeReadable } from "@openagentinbox/mail-engine";
import { ValidationError } from "@openagentinbox/shared";
import {
  address, mailTarget, maxMessageBytes, ProviderError,
  recipients, required, timeoutMs, type ProviderOptions,
} from "./common";
import type {
  InboundMessage, InboundProvider, InboundProviderCapabilities, OutboundProvider, OutboundProviderCapabilities, ProviderFields,
} from "./contracts";

export const pollingCapabilities: InboundProviderCapabilities = {
  supportsPush: false, supportsPolling: true, rawMessage: "original",
  supportsFolderSync: false, supportsFlagSync: false,
  supportsIdle: false, supportsUidl: false, supportsRawMime: true,
};

export const smtpCapabilities: OutboundProviderCapabilities = {
  supportsDeliveryEvents: false, supportsBounceEvents: false, supportsComplaintEvents: false,
  supportsCustomHeaders: true, supportsAttachments: true, supportsRawMime: true,
  supportsIdempotency: false, supportsTags: false, deliveryTrackingMode: "acceptance_only",
};

type SmtpRecipientError = { recipient?: string; responseCode?: number };

function smtpRejections(errors: SmtpRecipientError[] | undefined) {
  return errors?.flatMap(({ recipient, responseCode }) =>
    recipient && responseCode !== undefined ? [{ recipient, responseCode }] : []);
}

export function createSmtpProvider(fields: ProviderFields, options: ProviderOptions = {}): OutboundProvider {
  const username = fields.username;
  const password = fields.password;
  if (Boolean(username) !== Boolean(password)) throw new ValidationError("SMTP requires both username and password when authenticating");
  async function client(onData?: () => void) {
    const { host, hostname, port, secure, ca } = await mailTarget(fields, options);
    return createTransport({
      host, port, secure, requireTLS: !secure,
      auth: username && password ? { user: username, pass: password } : undefined,
      tls: {
        servername: isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: true,
        ca,
      },
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs,
      // Observe the DATA phase without recording the SMTP transcript or message.
      logger: onData ? { debug(details: { tnx?: string }, line?: string) {
        if (details?.tnx === "client" && line === "DATA") onData();
      } } : false,
      transactionLog: Boolean(onData), debug: false,
      disableFileAccess: true, disableUrlAccess: true,
    });
  }
  return {
    driver: "smtp",
    capabilities: smtpCapabilities,
    async testConnection() {
      const transport = await client();
      try {
        await transport.verify();
      } catch {
        throw new ProviderError("SMTP connection verification failed", "temporary");
      } finally {
        transport.close();
      }
    },
    async send(message) {
      let dataStarted = false;
      const transport = await client(() => { dataStarted = true; });
      try {
        const result = await transport.sendMail({
          envelope: { from: message.mailFrom ?? address(message.from), to: recipients(message).map(address) },
          raw: nodeReadable(message.raw),
        });
        return {
          messageId: result.messageId,
          accepted: result.accepted.map((recipient) => String(recipient)),
          rejected: result.rejected.map((recipient) => String(recipient)),
          recipientRejections: smtpRejections(result.rejectedErrors),
        };
      } catch (error) {
        const details = error as {
          responseCode?: number; code?: string; command?: string;
          rejected?: string[]; rejectedErrors?: SmtpRecipientError[];
        };
        if (details.command === "RCPT TO" && details.rejected?.length) {
          return { messageId: "", accepted: [], rejected: details.rejected,
            recipientRejections: smtpRejections(details.rejectedErrors) };
        }
        const responseCode = details.responseCode;
        // Nodemailer reports both early disconnects and lost DATA acknowledgments as CONN.
        const ambiguous = dataStarted && (details.command === "CONN" || !responseCode);
        const outcome = ambiguous ? "unknown"
          : responseCode && responseCode >= 500 ? "permanent"
          : details.code === "EAUTH" ? "permanent"
          : responseCode && responseCode >= 400 ? "temporary"
          : details.command && details.command !== "DATA" ? "temporary" : "unknown";
        throw new ProviderError("SMTP submission failed", outcome, responseCode ? String(responseCode) : details.code);
      } finally {
        transport.close();
      }
    },
  };
}

export function createImapProvider(fields: ProviderFields, options: ProviderOptions = {}): InboundProvider {
  const username = required(fields, "username");
  const password = required(fields, "password");
  const mailbox = fields.mailbox ?? "INBOX";
  async function withMailbox<T>(action: (client: ImapFlow) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const { host, hostname, port, secure, ca } = await mailTarget(fields, options);
    signal?.throwIfAborted();
    const client = new ImapFlow({
      host, port, secure, doSTARTTLS: !secure, servername: hostname,
      tls: { rejectUnauthorized: true, ca },
      auth: { user: username, pass: password },
      disableAutoIdle: true, logger: false,
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: 90_000,
      maxIdleTime: 60_000,
    });
    const close = () => client.close();
    signal?.addEventListener("abort", close, { once: true });
    client.on("error", close);
    try {
      await client.connect();
      await client.mailboxOpen(mailbox, { readOnly: true });
      return await action(client);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ValidationError) throw error;
      throw new ProviderError("IMAP connection or mailbox operation failed", "temporary");
    } finally {
      signal?.removeEventListener("abort", close);
      client.close();
    }
  }
  return {
    driver: "imap",
    capabilities: { ...pollingCapabilities, supportsIdle: true, supportsFolderSync: true },
    async testConnection() {
      await withMailbox(async () => {});
    },
    async poll(cursor, signal) {
      return withMailbox(async (client) => {
        if (!client.mailbox) throw new Error("Missing selected mailbox");
        const uidValidity = String(client.mailbox.uidValidity);
        const previous = cursor.uidValidity === uidValidity && typeof cursor.lastUid === "number"
          && Number.isSafeInteger(cursor.lastUid) && cursor.lastUid >= 0 ? cursor.lastUid : 0;
        const matches = await client.search({ uid: `${previous + 1}:*` }, { uid: true });
        const selected = (matches || []).filter((uid) => uid > previous).sort((a, b) => a - b).slice(0, 20);
        const messages: InboundMessage[] = [];
        let lastUid = previous;
        let skippedCount = 0;
        let total = 0;
        for (const uid of selected) {
          signal?.throwIfAborted();
          const metadata = await client.fetchOne(String(uid), { size: true }, { uid: true });
          if (!metadata) { lastUid = uid; continue; }
          if ((metadata.size ?? 0) > maxMessageBytes) {
            lastUid = uid;
            skippedCount++;
            continue;
          }
          const message = await client.fetchOne(String(uid), { source: { maxLength: maxMessageBytes + 1 }, size: true }, { uid: true });
          if (!message) { lastUid = uid; continue; }
          if ((message.size ?? 0) > maxMessageBytes || (message.source?.length ?? 0) > maxMessageBytes) {
            lastUid = uid;
            skippedCount++;
            continue;
          }
          if (!message.source || (message.size ?? metadata.size ?? message.source.length) !== message.source.length) {
            throw new ProviderError("IMAP did not return the full message source", "temporary");
          }
          if (total + message.source.length > maxMessageBytes) break;
          total += message.source.length;
          messages.push({ key: `imap:${mailbox}:${uidValidity}:${uid}`, raw: message.source, originalRaw: true });
          lastUid = uid;
        }
        return { messages, cursor: { uidValidity, lastUid }, skippedCount };
      }, signal);
    },
    async waitForChanges(signal) {
      await withMailbox(async (client) => {
        if (!client.capabilities.has("IDLE")) {
          await delay(30_000, undefined, { signal });
          return;
        }
        const closeOnExists = () => client.close();
        client.once("exists", closeOnExists);
        try {
          await client.idle();
        } catch {
          // A closed socket is also a cue for the next durable polling cycle.
          signal?.throwIfAborted();
        } finally {
          client.off("exists", closeOnExists);
        }
      }, signal);
    },
  };
}
