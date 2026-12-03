import type { Readable } from "node:stream";
import type {
  DeliveryStatus, InboundProviderCapabilities as InboundCapabilities, OutboundProviderCapabilities as OutboundCapabilities,
} from "@openagentinbox/shared";

export type InboundDriver = "cloudflare" | "resend" | "ses" | "imap" | "pop3";
export type OutboundDriver = "cloudflare" | "resend" | "ses" | "smtp";
export type ProviderFields = Readonly<Record<string, string | undefined>>;

export type InboundProviderCapabilities = InboundCapabilities & {
  supportsIdle: boolean;
  supportsUidl: boolean;
  supportsRawMime: boolean;
};

export type OutboundProviderCapabilities = OutboundCapabilities & {
  supportsBounceEvents: boolean;
  supportsRawMime: boolean;
  supportsTags: boolean;
  deliveryTrackingMode: "webhook" | "acceptance_only" | "none";
};

export type InboundMessage = {
  key: string;
  raw: ReadableStream<Uint8Array> | Uint8Array;
  recipients?: string[];
  sender?: string;
  originalRaw?: boolean;
};

export type DeliveryEvent = {
  id: string;
  messageId: string;
  rfcMessageId?: string;
  status: DeliveryStatus;
  recipients: string[];
  occurredAt: Date;
  type: string;
};

export type WebhookResult = { messages: InboundMessage[]; events: DeliveryEvent[] };
export type SyncCursor = Record<string, unknown>;
export type PollResult = { messages: InboundMessage[]; cursor: SyncCursor; skippedCount?: number };
export type BinarySource = Uint8Array | ReadableStream<Uint8Array> | Readable;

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
  attachments?: { filename: string; content: BinarySource; contentType?: string; cid?: string }[];
  tags?: { name: string; value: string }[];
  raw: BinarySource;
  idempotencyKey: string;
};

export type OutboundSubmission = {
  messageId: string;
  accepted?: string[];
  rejected?: string[];
  recipientRejections?: { recipient: string; responseCode: number }[];
  events?: DeliveryEvent[];
};

export interface InboundProvider {
  readonly driver: InboundDriver;
  readonly capabilities: InboundProviderCapabilities;
  testConnection(): Promise<void>;
  handleWebhook?(request: Request): Promise<WebhookResult>;
  poll?(cursor: SyncCursor, signal?: AbortSignal): Promise<PollResult>;
  waitForChanges?(signal?: AbortSignal): Promise<void>;
}

export interface OutboundProvider {
  readonly driver: OutboundDriver;
  readonly capabilities: OutboundProviderCapabilities;
  testConnection(): Promise<void>;
  send(message: OutboundMessage): Promise<OutboundSubmission>;
  handleWebhook?(request: Request): Promise<WebhookResult>;
}
