import type { Readable } from "node:stream";
import type { DeliveryStatus, providerDriverSchema } from "@openagentinbox/shared";

export type ProviderDriver = keyof typeof providerDriverSchema.enum;
export type ProviderFields = Readonly<Record<string, string | undefined>>;

export type { InboundProviderCapabilities, OutboundProviderCapabilities, ProviderCapabilities } from "@openagentinbox/shared";

export type InboundMessage = {
  key: string;
  legacyKey?: string;
  previousDelivery?: { key: string; fingerprint: string };
  raw: ReadableStream<Uint8Array> | Uint8Array;
  recipients?: string[];
  sender?: string;
  originalRaw?: boolean;
};

export type DeliveryEvent = {
  id: string;
  messageId: string;
  rfcMessageId?: string;
  reason?: string;
  status: DeliveryStatus;
  recipients: string[];
  occurredAt: Date;
  type: string;
};

export type WebhookResult = { messages: InboundMessage[]; events: DeliveryEvent[] };
export type ProviderWebhook = { handleWebhook(request: Request): Promise<WebhookResult> };
export type BinarySource = Uint8Array | ReadableStream<Uint8Array> | Readable;
export type SizedSource = { size: number; open(): BinarySource };

export type OutboundMessage = {
  from: string;
  mailFrom?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: { filename: string; content: SizedSource; contentType?: string; cid?: string }[];
  tags?: { name: string; value: string }[];
  /** Legacy messages may need a storage HEAD when a raw adapter reads size. */
  raw: { readonly size: number | Promise<number>; open(): BinarySource };
  signal?: AbortSignal;
  idempotencyKey: string;
};

export type OutboundSubmission = {
  messageId: string;
  /** RFC Message-ID visible to recipients when supplied by the provider. */
  messageIdHeader?: string;
  accepted?: string[];
  rejected?: string[];
  recipientRejections?: { recipient: string; responseCode: number }[];
  events?: DeliveryEvent[];
};

export interface InboundProvider {
  testConnection(): Promise<void>;
  handleWebhook(request: Request): Promise<WebhookResult>;
}

export interface OutboundProvider {
  testConnection(): Promise<void>;
  send(message: OutboundMessage): Promise<OutboundSubmission>;
}
