import { createPublicKey, verify as verifySignature } from "node:crypto";
import { GetObjectCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import {
  GetAccountCommand, SendEmailCommand, SESv2Client, type Attachment, type EmailContent, type SendEmailCommandInput,
} from "@aws-sdk/client-sesv2";
import { ConfirmSubscriptionCommand, SNSClient } from "@aws-sdk/client-sns";
import { ValidationError, type DeliveryStatus } from "@openagentinbox/shared";
import {
  address, emptyWebhook, maxMessageBytes, parseJson, parseObject, ProviderError, readBytes, readWebhookBody, recipients,
  required, strings, textField, timestamp, timeoutMs, WebhookVerificationError, type ProviderOptions,
} from "./common";
import type {
  InboundProvider, InboundProviderCapabilities, OutboundMessage, OutboundProvider, OutboundProviderCapabilities, ProviderFields, ProviderWebhook, WebhookResult,
} from "./contracts";

export type SesOptions = ProviderOptions & {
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
  const { accessKeyId, secretAccessKey, sessionToken } = fields;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new ValidationError("AWS requires both access key fields");
  return {
    region,
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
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

function snsReceiver(topicArn: string, fields: ProviderFields, options: SesOptions) {
  const config = awsConfig(fields);
  const origin = expectedSnsOrigin(topicArn, config.region);
  const fetcher = options.fetch ?? fetch;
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
    if (certUrl.search || !/^\/SimpleNotificationService-[a-f0-9]+\.pem$/i.test(certUrl.pathname)) {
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
    let key;
    try {
      const certificate = await fetcher(certUrl, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (!certificate.ok || !certificate.body) throw new Error();
      key = createPublicKey(await readBytes(certificate.body, 32 * 1024));
    } catch {
      throw new ProviderError("SNS signing certificate could not be retrieved", "temporary");
    }
    if (!verifySignature(envelope.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
      Buffer.from(canonical), key, Buffer.from(signature, "base64"))) {
      throw new WebhookVerificationError();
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
      throw new ValidationError("SES message exceeds the byte limit");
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
      if (!result || result.payload.notificationType !== "Received") return emptyWebhook();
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
    driver: "ses", capabilities: sesInboundCapabilities, testConnection: receipt.testConnection,
    async handleWebhook(request) { return receipt.receive(await readEnvelope(request)); },
  };
}

async function formatMessage(message: OutboundMessage): Promise<EmailContent> {
  const attachments: Attachment[] = [];
  let remaining = maxMessageBytes;
  for (const { filename, content, contentType, cid } of message.attachments ?? []) {
    const bytes = await readBytes(content, remaining);
    remaining -= bytes.length;
    attachments.push({
      FileName: filename, RawContent: bytes, ContentType: contentType, ContentId: cid,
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
      Headers: Object.entries(message.headers ?? {}).map(([Name, Value]) => ({ Name, Value })),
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
  const client = new SESv2Client(config);
  const send: NonNullable<SesOptions["sendSes"]> = options.sendSes ?? ((command) => {
    const requestOptions = { abortSignal: AbortSignal.timeout(timeoutMs) };
    return command instanceof SendEmailCommand ? client.send(command, requestOptions) : client.send(command, requestOptions);
  });
  const receive = fields.eventsTopicArn ? createSesEventHandler(fields.eventsTopicArn, fields, options) : undefined;
  return {
    driver: "ses",
    capabilities: sesOutboundCapabilities(fields),
    async testConnection() {
      const account = await send(new GetAccountCommand({})).catch(() => {
        throw new ProviderError("Amazon SES account verification failed", "temporary");
      });
      if (!account.SendingEnabled) throw new ProviderError("Amazon SES sending is disabled", "permanent");
    },
    async send(message) {
      const formatted = fields.format === "formatted";
      const input: SendEmailCommandInput = {
        FromEmailAddress: formatted ? message.from : message.mailFrom ?? address(message.from),
        Destination: {
          ToAddresses: message.to.map(address), CcAddresses: message.cc?.map(address), BccAddresses: message.bcc?.map(address),
        },
        ReplyToAddresses: formatted ? message.replyTo : undefined,
        ConfigurationSetName: fields.configurationSet,
        EmailTags: message.tags?.map(({ name, value }) => ({ Name: name, Value: value })),
        Content: formatted ? await formatMessage(message) : { Raw: { Data: await readBytes(message.raw) } },
      };
      const result = await send(new SendEmailCommand(input)).catch((error: unknown) => {
        const details = error as { $metadata?: { httpStatusCode?: number }; name?: string };
        const code = details.$metadata?.httpStatusCode;
        const outcome = code === 429 || details.name === "TooManyRequestsException" ? "temporary"
          : code && code >= 400 && code < 500 ? "permanent" : "unknown";
        throw new ProviderError("Amazon SES submission failed", outcome, code ? String(code) : undefined);
      });
      if (!result.MessageId) throw new ProviderError("Amazon SES returned no message ID", "unknown");
      return { messageId: result.MessageId, accepted: recipients(message).map(address), rejected: [] };
    },
    handleWebhook: receive ? async (request) => receive(await readEnvelope(request)) : undefined,
  };
}

function createSesEventHandler(topicArn: string, fields: ProviderFields, options: SesOptions) {
  const receive = snsReceiver(topicArn, fields, options);
  return async (envelope: Record<string, unknown>): Promise<WebhookResult> => {
    const result = await receive(envelope);
    if (!result) return emptyWebhook();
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
      id, type, status, messageId, recipients,
      occurredAt: fields.timestamp ? timestamp(fields.timestamp) : eventTime,
    }] };
  };
}

export function createSesWebhook(fields: ProviderFields, options: SesOptions = {}): ProviderWebhook {
  const receipt = fields.inboundTopicArn ? createSesReceiptHandler(fields, options) : undefined;
  const events = fields.eventsTopicArn ? createSesEventHandler(fields.eventsTopicArn, fields, options) : undefined;
  return {
    async handleWebhook(request) {
      const envelope = await readEnvelope(request);
      if (receipt && envelope.TopicArn === fields.inboundTopicArn) return receipt.receive(envelope);
      if (events && envelope.TopicArn === fields.eventsTopicArn) return events(envelope);
      throw new WebhookVerificationError();
    },
  };
}
