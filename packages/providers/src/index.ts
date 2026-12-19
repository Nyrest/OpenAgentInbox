import {
  cloudflareInboundCapabilities, cloudflareOutboundCapabilities, createCloudflareInbound, createCloudflareOutbound,
} from "./cloudflare";
import type { InboundProvider, OutboundProvider, ProviderCapabilities, ProviderDriver, ProviderFields, ProviderWebhook } from "./contracts";
import { createResendInbound, createResendOutbound, createResendWebhook, resendInboundCapabilities, resendOutboundCapabilities } from "./resend";
import { createSesInbound, createSesOutbound, createSesWebhook, sesInboundCapabilities, sesOutboundCapabilities, type SesOptions } from "./ses";

export * from "./contracts";
export { ProviderError, WebhookVerificationError, type ProviderFetch, type ProviderOptions } from "./common";
export { type SesOptions } from "./ses";
export { cloudflareWorkerUserAgent, generateCloudflareEmailWorker, managedWorkerEndpoint, managedWorkerVersions, WORKER_VERSION } from "./cloudflare";
export * from "./cloudflare-dns";
export * from "./cloudflare-setup";
export * from "./aws-setup";
export * from "./dns-hosts";
export * from "./dns-records";
export * from "./resend-domains";
export * from "./resend-webhooks";
export { resendKeyAccess, ResendSetupError, type ResendSetupProblem } from "./resend-setup";

export function createInboundProvider(driver: ProviderDriver, fields: ProviderFields, options?: SesOptions): InboundProvider {
  switch (driver) {
    case "cloudflare": return createCloudflareInbound(fields, options);
    case "resend": return createResendInbound(fields, options);
    case "ses": return createSesInbound(fields, options);
  }
}

export function createOutboundProvider(driver: ProviderDriver, fields: ProviderFields, options?: SesOptions): OutboundProvider {
  switch (driver) {
    case "cloudflare": return createCloudflareOutbound(fields, options);
    case "resend": return createResendOutbound(fields, options);
    case "ses": return createSesOutbound(fields, options);
  }
}

function getInboundCapabilities(driver: ProviderDriver) {
  switch (driver) {
    case "cloudflare": return cloudflareInboundCapabilities;
    case "resend": return resendInboundCapabilities;
    case "ses": return sesInboundCapabilities;
  }
}

export function getOutboundCapabilities(driver: ProviderDriver, fields: ProviderFields = {}) {
  switch (driver) {
    case "cloudflare": return cloudflareOutboundCapabilities(fields);
    case "resend": return resendOutboundCapabilities(fields);
    case "ses": return sesOutboundCapabilities(fields);
  }
}

export function getProviderCapabilities(driver: ProviderDriver, fields: ProviderFields): ProviderCapabilities {
  let send: boolean;
  let receive: boolean;
  let deliveryEvents: boolean;
  switch (driver) {
    case "cloudflare":
      send = Boolean(fields.accountId && fields.apiToken);
      receive = Boolean(fields.webhookSecret);
      deliveryEvents = false;
      break;
    case "resend":
      send = Boolean(fields.apiKey);
      receive = send && Boolean(fields.webhookSecret);
      deliveryEvents = receive;
      break;
    case "ses":
      send = Boolean(fields.region && fields.accessKeyId && fields.secretAccessKey);
      receive = send && Boolean(fields.inboundTopicArn);
      deliveryEvents = send && Boolean(fields.eventsTopicArn);
      break;
  }
  return {
    ...(send ? getOutboundCapabilities(driver, fields) : {}),
    ...(receive ? getInboundCapabilities(driver) : {}),
    receive, send, deliveryEvents,
  };
}

export function createProviderWebhook(driver: ProviderDriver, fields: ProviderFields, options?: SesOptions): ProviderWebhook | undefined {
  const { receive, deliveryEvents } = getProviderCapabilities(driver, fields);
  if (!receive && !deliveryEvents) return undefined;
  switch (driver) {
    case "cloudflare": return createCloudflareInbound(fields);
    case "resend": return createResendWebhook(fields, options);
    case "ses": return createSesWebhook(fields, options);
  }
}
