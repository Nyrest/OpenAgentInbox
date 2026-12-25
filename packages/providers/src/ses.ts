import { createPublicKey, verify as verifySignature } from "node:crypto";
import { domainToASCII } from "node:url";
import { encodeWords } from "nodemailer/lib/mime-funcs";
import { GetObjectCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import {
  GetAccountCommand, SendEmailCommand, SESv2Client, type Attachment, type EmailContent, type SendEmailCommandInput, type SESv2ClientConfig,
} from "@aws-sdk/client-sesv2";
import { ConfirmSubscriptionCommand, SNSClient } from "@aws-sdk/client-sns";
import { PayloadTooLargeError, ValidationError, type DeliveryStatus } from "@openagentinbox/shared";
import { rawSource, SendBody } from "./send-body";
import {
  address, checkRecipients, checkSize, connectionFailure, emptyWebhook, maxMessageBytes, outboundLimit, parseJson, parseObject,
  ProviderError, readBytes, readWebhookBody, recipients, required, sendErrorDetail, strings, textField, timestamp,
  timeoutMs, vendorUserAgent, WebhookVerificationError, type ProviderOptions,
} from "./common";
import type {
  InboundProvider, InboundProviderCapabilities, OutboundMessage, OutboundProvider, OutboundProviderCapabilities, ProviderFields, ProviderWebhook, WebhookResult,
} from "./contracts";

export type SesOptions = ProviderOptions & {
  requestHandler?: SESv2ClientConfig["requestHandler"];
  sendSes?: (command: SendEmailCommand | GetAccountCommand) => Promise<{ MessageId?: string; SendingEnabled?: boolean }>;
  getRawObject?: (bucket: string, key: string) => Promise<ReadableStream<Uint8Array>>;
  headBucket?: (bucket: string) => Promise<void>;
  confirmSubscription?: (topicArn: string, token: string) => Promise<void>;
};

export const sesInboundCapabilities: InboundProviderCapabilities = {
  supportsPush: true, rawMessage: "original", supportsRawMime: true,
};

export function sesOutboundCapabilities(fields: ProviderFields): OutboundProviderCapabilities {
  const webhook = Boolean(fields.eventsTopicArn);
  return {
    supportsDeliveryEvents: webhook, supportsBounceEvents: webhook, supportsComplaintEvents: webhook,
    supportsCustomHeaders: true, supportsAttachments: true, supportsRawMime: true,
    supportsTags: true, supportsIdempotency: false, deliveryTrackingMode: webhook ? "webhook" : "acceptance_only",
  };
}

function awsConfig(fields: ProviderFields) {
  const region = required(fields, "region");
  if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) throw new ValidationError("Invalid AWS region");
  return {
    region,
    credentials: {
      accessKeyId: required(fields, "accessKeyId"), secretAccessKey: required(fields, "secretAccessKey"),
      sessionToken: fields.sessionToken,
    },
    // The workload must decide whether retrying a send could cause duplicate delivery.
    maxAttempts: 1,
  };
}

function expectedSnsOrigin(topicArn: string, region: string) {
  const match = /^arn:(aws|aws-us-gov|aws-cn):sns:([a-z0-9-]+):\d{12}:[A-Za-z\d_\-.]{1,256}$/.exec(topicArn);
  if (!match || match[2] !== region) throw new ValidationError("Invalid SNS topic ARN or region");
  return `https://sns.${region}.amazonaws.com${match[1] === "aws-cn" ? ".cn" : ""}`;
}

function snsUrl(value: unknown, origin: string): URL {
  try {
    const url = new URL(typeof value === "string" ? value : "");
    if (url.origin !== origin || url.username || url.password || url.hash) throw new Error();
    return url;
  } catch {
    throw new WebhookVerificationError();
  }
}

// Adapters are created per webhook. Share only successfully verified keys from the same HTTPS transport.
const snsKeys = new WeakMap<NonNullable<SesOptions["fetch"]>, Map<string, {
  expires: number; key: ReturnType<typeof createPublicKey>;
}>>();

function snsReceiver(topicArn: string, fields: ProviderFields, options: SesOptions) {
  const config = awsConfig(fields);
  const origin = expectedSnsOrigin(topicArn, config.region);
  const fetcher = options.fetch ?? fetch;
  if (!snsKeys.has(fetcher)) snsKeys.set(fetcher, new Map());
  const cache = snsKeys.get(fetcher)!;
  const confirm = options.confirmSubscription ?? (async (arn: string, token: string) => {
    const client = new SNSClient(config);
    try {
      await client.send(new ConfirmSubscriptionCommand({
        TopicArn: arn, Token: token, AuthenticateOnUnsubscribe: "true",
      }), { abortSignal: AbortSignal.timeout(timeoutMs) });
    } finally {
      client.destroy();
    }
  });

  return async (envelope: Record<string, unknown>) => {
    if (envelope.TopicArn !== topicArn || !["1", "2"].includes(String(envelope.SignatureVersion))
      || !["Notification", "SubscriptionConfirmation", "UnsubscribeConfirmation"].includes(String(envelope.Type))) {
      throw new WebhookVerificationError();
    }
    const eventTime = timestamp(envelope.Timestamp);
    if (eventTime.valueOf() > Date.now() + 300_000) throw new WebhookVerificationError();
    const certUrl = snsUrl(envelope.SigningCertURL, origin);
    if (certUrl.search || !/^\/SimpleNotificationService-[a-z0-9_-]{1,128}\.pem$/i.test(certUrl.pathname)) {
      throw new WebhookVerificationError();
    }
    const isNotification = envelope.Type === "Notification";
    const keys = isNotification
      ? ["Message", "MessageId", ...(envelope.Subject !== undefined ? ["Subject"] : []), "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
    const signature = textField(envelope.Signature);
    if (!signature || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature) || keys.some((key) => typeof envelope[key] !== "string")) {
      throw new WebhookVerificationError();
    }
    const canonical = keys.map((key) => `${key}\n${envelope[key]}\n`).join("");
    const cached = cache.get(certUrl.href);
    let key = cached && cached.expires > Date.now() ? cached.key : undefined;
    if (!key) {
      try {
        const certificate = await fetcher(certUrl, {
          headers: { "user-agent": vendorUserAgent }, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        });
        if (!certificate.ok || !certificate.body) throw new Error();
        key = createPublicKey(await readBytes(certificate.body, 32 * 1024));
      } catch {
        throw new ProviderError("SNS signing certificate could not be retrieved", "temporary");
      }
    }
    if (!verifySignature(envelope.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
      Buffer.from(canonical), key, Buffer.from(signature, "base64"))) {
      throw new WebhookVerificationError();
    }
    if (cached?.key !== key) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(certUrl.href, { key, expires: Date.now() + 3600_000 });
    }

    if (envelope.Type === "SubscriptionConfirmation") {
      const confirmation = snsUrl(envelope.SubscribeURL, origin);
      if (confirmation.pathname !== "/" || confirmation.searchParams.get("Action") !== "ConfirmSubscription"
        || confirmation.searchParams.get("TopicArn") !== topicArn
        || confirmation.searchParams.get("Token") !== envelope.Token
        || Date.now() - eventTime.valueOf() > 900_000) throw new WebhookVerificationError();
      try {
        // Use the verified ARN and token, never make a transport request to SubscribeURL.
        await confirm(topicArn, String(envelope.Token));
      } catch {
        throw new ProviderError("SNS subscription could not be confirmed", "temporary");
      }
    }
    return isNotification
      ? { id: String(envelope.MessageId), eventTime, payload: parseJson(String(envelope.Message)) }
      : null;
  };
}

function createSesReceiptHandler(fields: ProviderFields, options: SesOptions) {
  const config = awsConfig(fields);
  const receive = snsReceiver(required(fields, "inboundTopicArn"), fields, options);
  const s3 = new S3Client(config);
  const configuredBucket = fields.inboundBucket;
  const getRawObject = options.getRawObject ?? (async (bucket: string, key: string) => {
    const item = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(timeoutMs) });
    if (!item.Body) throw new ProviderError("SES source object is empty", "temporary");
    if (typeof item.ContentLength === "number" && item.ContentLength > maxMessageBytes) {
      throw new PayloadTooLargeError("SES message exceeds the byte limit");
    }
    return item.Body.transformToWebStream() as ReadableStream<Uint8Array>;
  });
  return {
    async testConnection() {
      if (!configuredBucket) return;
      try {
        if (options.headBucket) await options.headBucket(configuredBucket);
        else await s3.send(new HeadBucketCommand({ Bucket: configuredBucket }), { abortSignal: AbortSignal.timeout(timeoutMs) });
      } catch {
        throw new ProviderError("SES source bucket verification failed", "temporary");
      }
    },
    async receive(envelope: Record<string, unknown>): Promise<WebhookResult> {
      const result = await receive(envelope);
      if (!result) return emptyWebhook();
      if (result.payload.notificationType !== "Received") {
        return fields.inboundTopicArn === fields.eventsTopicArn ? sesEvent(result) : emptyWebhook();
      }
      const mail = parseObject(result.payload.mail);
      const receipt = parseObject(result.payload.receipt);
      const action = parseObject(receipt.action);
      const messageId = textField(mail.messageId);
      if (!messageId) throw new ValidationError("SES receipt is missing the message ID");
      let raw: Uint8Array | ReadableStream<Uint8Array>;
      if (action.type === "S3") {
        const key = textField(action.objectKey);
        if (!configuredBucket || action.bucketName !== configuredBucket || !key || (fields.inboundObjectPrefix && !key.startsWith(fields.inboundObjectPrefix))) {
          throw new WebhookVerificationError();
        }
        try {
          raw = await getRawObject(configuredBucket, key);
        } catch (error) {
          if (error instanceof ValidationError) throw error;
          throw new ProviderError("SES source object could not be read", "temporary");
        }
      } else if (action.type === "SNS" && typeof result.payload.content === "string") {
        if (typeof action.encoding === "string" && action.encoding.toLowerCase() === "base64") {
          const encoded = result.payload.content;
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new ValidationError("Malformed SES raw message");
          raw = Buffer.from(encoded, "base64");
        } else {
          raw = Buffer.from(result.payload.content, "utf8");
        }
      } else {
        throw new ValidationError("SES receipt contains no supported raw message");
      }
      const actualRecipients = strings(receipt.recipients);
      return { messages: [{
        key: `ses:${messageId}`, raw, sender: textField(mail.source),
        recipients: actualRecipients.length ? actualRecipients : strings(mail.destination), originalRaw: true,
      }], events: [] };
    },
  };
}

async function readEnvelope(request: Request) {
  return parseJson((await readWebhookBody(request)).toString("utf8"));
}

export function createSesInbound(fields: ProviderFields, options: SesOptions = {}): InboundProvider {
  const receipt = createSesReceiptHandler(fields, options);
  return {
    testConnection: receipt.testConnection,
    async handleWebhook(request) { return receipt.receive(await readEnvelope(request)); },
  };
}

function sesAddress(value: string, named = true) {
  const email = address(value);
  const at = email.lastIndexOf("@");
  const domain = domainToASCII(email.slice(at + 1));
  if (at < 1 || !domain || /[^\x21-\x7e]/.test(email.slice(0, at))) {
    throw new ProviderError("Invalid SES email address", "permanent", "invalid_address");
  }
  const mailbox = email.slice(0, at + 1) + domain;
  if (!named || value === email) return mailbox;
  const display = value.slice(0, value.lastIndexOf("<")).trim();
  const name = /[^\x20-\x7e]/.test(display)
    ? encodeWords(display.replace(/^"|"$/g, "").replace(/\\(["\\])/g, "$1"), "B", 75) : display;
  return `${name} <${mailbox}>`;
}

function formatMessage(message: OutboundMessage, body: SendBody): EmailContent {
  const headers = Object.entries(message.headers ?? {})
    .filter(([name]) => !/^(?:from|to|cc|bcc|reply-to|subject|date|message-id|return-path|mime-version|content-type|content-disposition)$/i.test(name))
    .map(([Name, Value]) => ({ Name, Value }));
  if (headers.length > 15 || headers.some(({ Name, Value }) => !/^[!-9;-~]{1,126}$/.test(Name)
    || !/^[ -~]{1,995}$/.test(Value) || Name.length + Value.length > 996)) {
    throw new ProviderError("Invalid SES headers", "permanent", "header_limits");
  }
  const attachments: Attachment[] = [];
  for (const { filename, content, contentType, cid } of message.attachments ?? []) {
    if (!filename || filename.length > 255 || [contentType, cid].some(v => v !== undefined && (!v || v.length > 78))) {
      throw new ProviderError("Invalid SES attachment metadata", "permanent", "attachment_metadata");
    }
    attachments.push({
      FileName: filename, RawContent: body.binary(content, outboundLimit * 0.75), ContentType: contentType, ContentId: cid,
      ContentDisposition: cid ? "INLINE" : "ATTACHMENT", ContentTransferEncoding: "BASE64",
    });
  }
  return {
    Simple: {
      Subject: { Data: message.subject, Charset: "UTF-8" },
      Body: {
        Text: message.text === undefined ? undefined : { Data: message.text, Charset: "UTF-8" },
        Html: message.html === undefined ? undefined : { Data: message.html, Charset: "UTF-8" },
      },
      Attachments: attachments,
      Headers: headers,
    },
  };
}

const sesEvents: Record<string, { status: DeliveryStatus; property: string; recipientKey?: string }> = {
  Delivery: { status: "delivered", property: "delivery", recipientKey: "recipients" },
  Bounce: { status: "bounced", property: "bounce", recipientKey: "bouncedRecipients" },
  Complaint: { status: "complained", property: "complaint", recipientKey: "complainedRecipients" },
  DeliveryDelay: { status: "deferred", property: "deliveryDelay", recipientKey: "delayedRecipients" },
  Reject: { status: "failed", property: "reject" },
  "Rendering Failure": { status: "failed", property: "failure" },
  Send: { status: "accepted", property: "send" },
};

export function createSesOutbound(fields: ProviderFields, options: SesOptions = {}): OutboundProvider {
  const config = awsConfig(fields);
  const client = new SESv2Client({ ...config, requestHandler: options.requestHandler });
  return {
    async testConnection() {
      const command = new GetAccountCommand({});
      const account = await (options.sendSes?.(command) ?? client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) })).catch(() => {
        throw new ProviderError("Amazon SES account verification failed", "temporary");
      });
      if (!account.SendingEnabled) throw new ProviderError("Amazon SES sending is disabled", "permanent");
    },
    async send(message) {
      checkRecipients(message);
      const formatted = fields.format === "formatted" && !!(message.text || message.html);
      using body = new SendBody(options, message.signal);
      const destination = (value: string) => sesAddress(value, formatted);
      const input: SendEmailCommandInput = {
        FromEmailAddress: formatted ? sesAddress(message.from) : sesAddress(message.mailFrom ?? message.from, false),
        Destination: {
          ToAddresses: message.to.map(destination), CcAddresses: message.cc?.map(destination), BccAddresses: message.bcc?.map(destination),
        },
        ReplyToAddresses: formatted ? message.replyTo?.map(destination) : undefined,
        ConfigurationSetName: fields.configurationSet,
        EmailTags: message.tags?.map(({ name, value }) => ({ Name: name, Value: value })),
        Content: formatted ? formatMessage(message, body) : { Raw: { Data: body.binary(await rawSource(message.raw), outboundLimit) } },
      };
      // Check the command input even when a caller supplies its own SDK sender.
      const metadata = JSON.stringify(input, (key, value) =>
        key === "RawContent" || (key === "Data" && !formatted) ? "" : value);
      checkSize(Buffer.byteLength(metadata) + body.encodedSize, outboundLimit);
      const command = new SendEmailCommand(input);
      command.middlewareStack.add(next => async args => {
        const request = args.request as { body: unknown; headers: Record<string, string> };
        const json = request.body instanceof Uint8Array ? Buffer.from(request.body).toString() : request.body;
        if (typeof json !== "string") throw new Error("Unexpected SES request body");
        if (formatted && !message.attachments?.length) {
          request.body = json;
          return next(args);
        }
        const signed = await body.signed(json, outboundLimit);
        request.body = signed.body;
        Object.assign(request.headers, signed.headers);
        try {
          return await next(args);
        } finally {
          signed.body.destroy();
        }
      }, { step: "build", priority: "low", name: "streamEmail" });
      // Stop reading storage as soon as response headers arrive, before SDK deserialization.
      command.middlewareStack.add(next => async args => {
        const result = await next(args);
        body.stopUpload();
        return result;
      }, { step: "deserialize", priority: "low", name: "stopEmailUpload" });
      const result = await (options.sendSes?.(command) ?? client.send(command, { abortSignal: body.signal })).catch((error: unknown) => {
        if (error instanceof ProviderError) throw error;
        const details = error as { $metadata?: { httpStatusCode?: number }; name?: string; message?: string };
        const code = details.$metadata?.httpStatusCode;
        if (!code) throw connectionFailure(error, undefined, body);
        if (code >= 500 || code === 408) {
          throw new ProviderError("Amazon SES submission unconfirmed", body.unconfirmed, String(code), "No definitive SES submission response");
        }
        const throttled = ["TooManyRequestsException", "SendingPausedException", "LimitExceededException",
          "Throttling", "ThrottlingException"].includes(details.name ?? "");
        const outcome = code === 429 || throttled ? "temporary" : code >= 400 ? "permanent" : body.unconfirmed;
        throw new ProviderError("Amazon SES submission failed", outcome, String(code),
          sendErrorDetail([details.name, details.message].filter(Boolean).join(": "), fields, message));
      });
      if (!result.MessageId) throw new ProviderError("Amazon SES returned no message ID", body.unconfirmed, "ses:missing_id", "Missing message ID");
      body.requireComplete();
      return { messageId: result.MessageId, accepted: recipients(message).map(address), rejected: [] };
    },
  };
}

function sesEvent(result: { id: string; eventTime: Date; payload: Record<string, unknown> }): WebhookResult {
  const { id, payload, eventTime } = result;
  const type = textField(payload.eventType) ?? textField(payload.notificationType);
  if (!type || !Object.hasOwn(sesEvents, type)) return emptyWebhook();
  const { status, property, recipientKey } = sesEvents[type]!;
  const mail = parseObject(payload.mail);
  const fields = payload[property] ? parseObject(payload[property]) : {};
  const messageId = textField(mail.messageId);
  if (!messageId) throw new ValidationError("SES event is missing the message ID");
  const list = recipientKey ? fields[recipientKey] : mail.destination;
  const recipients = (Array.isArray(list) ? list : []).flatMap((value) => {
    const email = typeof value === "string" ? value : textField(parseObject(value).emailAddress);
    return email ? [email] : [];
  });
  if (!recipients.length) return emptyWebhook();
  return { messages: [], events: [{
    id, type, messageId, recipients,
    // A soft bounce is tracked separately from hard bounces. This event never requeues mail.
    status: type === "Bounce" && fields.bounceType === "Transient" ? "deferred" : status,
    ...(type === "Reject" && textField(fields.reason) ? { reason: String(fields.reason).slice(0, 500) } : {}),
    occurredAt: fields.timestamp ? timestamp(fields.timestamp) : mail.timestamp ? timestamp(mail.timestamp) : eventTime,
  }] };
}

export function createSesWebhook(fields: ProviderFields, options: SesOptions = {}): ProviderWebhook {
  const receipt = fields.inboundTopicArn ? createSesReceiptHandler(fields, options) : undefined;
  const events = fields.eventsTopicArn ? snsReceiver(fields.eventsTopicArn, fields, options) : undefined;
  return {
    async handleWebhook(request) {
      const envelope = await readEnvelope(request);
      if (receipt && envelope.TopicArn === fields.inboundTopicArn) return receipt.receive(envelope);
      if (events && envelope.TopicArn === fields.eventsTopicArn) {
        const result = await events(envelope);
        return result ? sesEvent(result) : emptyWebhook();
      }
      throw new WebhookVerificationError();
    },
  };
}
