import {
  cloudflareInboundCapabilities, cloudflareOutboundCapabilities, createCloudflareInbound, createCloudflareOutbound,
} from "./cloudflare";
import type { InboundDriver, InboundProvider, OutboundDriver, OutboundProvider, ProviderFields } from "./contracts";
import { createImapProvider, createSmtpProvider, pollingCapabilities, smtpCapabilities } from "./mailbox";
import { createPop3Provider } from "./pop3";
import { createResendInbound, createResendOutbound, resendInboundCapabilities, resendOutboundCapabilities } from "./resend";
import { createSesInbound, createSesOutbound, sesInboundCapabilities, sesOutboundCapabilities, type SesOptions } from "./ses";

export * from "./contracts";
export { ProviderError, WebhookVerificationError, type ProviderFetch, type ProviderOptions } from "./common";
export { type SesOptions } from "./ses";
export { generateCloudflareEmailWorker } from "./cloudflare";
export * from "./cloudflare-dns";
export * from "./cloudflare-setup";
export * from "./aws-setup";
export * from "./dns-hosts";
export * from "./resend-domains";

export function createInboundProvider(driver: InboundDriver, fields: ProviderFields, options?: SesOptions): InboundProvider {
  switch (driver) {
    case "cloudflare": return createCloudflareInbound(fields);
    case "resend": return createResendInbound(fields, options);
    case "ses": return createSesInbound(fields, options);
    case "imap": return createImapProvider(fields, options);
    case "pop3": return createPop3Provider(fields, options);
  }
}

export function createOutboundProvider(driver: OutboundDriver, fields: ProviderFields, options?: SesOptions): OutboundProvider {
  switch (driver) {
    case "cloudflare": return createCloudflareOutbound(fields, options);
    case "resend": return createResendOutbound(fields, options);
    case "ses": return createSesOutbound(fields, options);
    case "smtp": return createSmtpProvider(fields, options);
  }
}

export function getInboundCapabilities(driver: InboundDriver, _fields?: ProviderFields) {
  switch (driver) {
    case "cloudflare": return cloudflareInboundCapabilities;
    case "resend": return resendInboundCapabilities;
    case "ses": return sesInboundCapabilities;
    case "imap": return { ...pollingCapabilities, supportsIdle: true, supportsFolderSync: true };
    case "pop3": return { ...pollingCapabilities, supportsUidl: true };
  }
}

export function getOutboundCapabilities(driver: OutboundDriver, fields: ProviderFields = {}) {
  switch (driver) {
    case "cloudflare": return cloudflareOutboundCapabilities(fields);
    case "resend": return resendOutboundCapabilities(fields);
    case "ses": return sesOutboundCapabilities(fields);
    case "smtp": return smtpCapabilities;
  }
}
