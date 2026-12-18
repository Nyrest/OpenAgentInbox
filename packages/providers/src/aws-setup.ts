import { createHash } from "node:crypto";
import {
  CreateBucketCommand, PutBucketLifecycleConfigurationCommand, PutBucketPolicyCommand, PutPublicAccessBlockCommand, S3Client,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import {
  CreateReceiptRuleCommand, CreateReceiptRuleSetCommand, DescribeActiveReceiptRuleSetCommand, SESClient,
  SetActiveReceiptRuleSetCommand, UpdateReceiptRuleCommand, type ReceiptRule,
} from "@aws-sdk/client-ses";
import {
  CreateConfigurationSetCommand, CreateConfigurationSetEventDestinationCommand, CreateEmailIdentityCommand, GetAccountCommand,
  GetEmailIdentityCommand, PutEmailIdentityMailFromAttributesCommand, SESv2Client, UpdateConfigurationSetEventDestinationCommand,
} from "@aws-sdk/client-sesv2";
import { CreateTopicCommand, SetTopicAttributesCommand, SNSClient, SubscribeCommand } from "@aws-sdk/client-sns";
import { ValidationError } from "@openagentinbox/shared";
import { normalizedDomain, ProviderError, timeoutMs } from "./common";

/** Regions with SES email receiving endpoints (AWS General Reference, Amazon SES endpoints). */
export const sesReceivingRegions = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "af-south-1", "ap-south-1", "ap-southeast-1", "ap-southeast-2",
  "ap-southeast-3", "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ca-central-1", "eu-central-1", "eu-west-1",
  "eu-west-2", "eu-west-3", "eu-south-1", "eu-north-1", "il-central-1", "me-south-1", "sa-east-1",
] as const;

/** IAM actions the guided SES setup uses. Shown to the user as a ready-to-paste policy. */
export const sesSetupPolicy = {
  Version: "2012-10-17",
  Statement: [{
    Sid: "OpenAgentInbox",
    Effect: "Allow",
    Action: [
      "ses:GetAccount", "ses:GetEmailIdentity", "ses:CreateEmailIdentity", "ses:PutEmailIdentityMailFromAttributes",
      "ses:SendEmail", "ses:SendRawEmail",
      "ses:CreateConfigurationSet", "ses:CreateConfigurationSetEventDestination", "ses:UpdateConfigurationSetEventDestination",
      "ses:DescribeActiveReceiptRuleSet", "ses:CreateReceiptRuleSet", "ses:SetActiveReceiptRuleSet",
      "ses:CreateReceiptRule", "ses:UpdateReceiptRule",
      "sns:CreateTopic", "sns:SetTopicAttributes", "sns:Subscribe", "sns:ConfirmSubscription",
      "s3:CreateBucket", "s3:PutBucketPolicy", "s3:PutBucketPublicAccessBlock", "s3:PutLifecycleConfiguration",
      "s3:GetObject", "s3:ListBucket",
    ],
    Resource: "*",
  }],
};

export type AwsCredentials = { region: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string };
type Sender = { send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown> };
export type AwsSetupClients = { sesv2: Sender; ses: Sender; sns: Sender; s3: Sender; destroy?: () => void };
export type DnsRecordHint = { type: "CNAME" | "MX"; name: string; value: string; priority?: number };
type MailFromStatus = "PENDING" | "SUCCESS" | "FAILED" | "TEMPORARY_FAILURE";

export class AwsSetupError extends ProviderError {
  constructor(message: string, readonly code: string | undefined, readonly status: number | undefined) {
    super(message, status === 429 || (status ?? 500) >= 500 ? "temporary" : "permanent", status ? String(status) : undefined);
    this.name = "AwsSetupError";
  }

  get isPermissionError() {
    return this.status === 403 || ["AccessDenied", "AccessDeniedException", "AuthorizationError", "UnrecognizedClientException",
      "InvalidClientTokenId", "SignatureDoesNotMatch", "InvalidAccessKeyId"].includes(this.code ?? "");
  }
}

export function validateAwsCredentials(input: {
  region: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string;
}): AwsCredentials {
  const region = input.region.trim();
  if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) throw new ValidationError("Choose an AWS region");
  const accessKeyId = input.accessKeyId?.trim();
  const secretAccessKey = input.secretAccessKey?.trim();
  if (!accessKeyId || !/^[A-Z0-9]{16,128}$/.test(accessKeyId)) throw new ValidationError("The access key ID doesn't look right");
  if (!secretAccessKey || !/^[\x21-\x7e]{16,256}$/.test(secretAccessKey)) throw new ValidationError("The secret access key doesn't look right");
  return { region, accessKeyId, secretAccessKey, sessionToken: input.sessionToken };
}

export function createAwsSetupClients(credentials: AwsCredentials): AwsSetupClients {
  const { region, accessKeyId, secretAccessKey, sessionToken } = credentials;
  const config = { region, credentials: { accessKeyId, secretAccessKey, sessionToken }, maxAttempts: 2 };
  const clients = { sesv2: new SESv2Client(config), ses: new SESClient(config), sns: new SNSClient(config), s3: new S3Client(config) };
  return {
    ...(clients as unknown as Omit<AwsSetupClients, "destroy">),
    destroy: () => Object.values(clients).forEach((client) => client.destroy()),
  };
}

function receiptRulePrefix(topicArn: string, suffix: string) {
  return topicArn.endsWith(`:openagentinbox-received-email-${suffix}`)
    ? `openagentinbox-receive-email-${suffix}` : `openagentinbox-${suffix}`;
}

function suffixFrom(id: string): string {
  const suffix = id.toLowerCase().replace(/[^a-z\d]/g, "").slice(0, 12);
  if (suffix.length < 6) throw new ValidationError("Invalid connection identifier");
  return suffix;
}

export function sesInboundMxRecord(region: string, domain: string): DnsRecordHint {
  return { type: "MX", name: normalizedDomain(domain), value: `inbound-smtp.${region}.amazonaws.com`, priority: 10 };
}

export function sesMailFromRecords(region: string, mailFromDomain: string) {
  const name = normalizedDomain(mailFromDomain);
  return [
    { type: "MX" as const, name, value: `feedback-smtp.${region}.amazonses.com`, priority: 10 },
    { type: "TXT" as const, name, value: "v=spf1 include:amazonses.com ~all" },
  ];
}

export class AwsSetupClient {
  readonly region: string;

  constructor(credentials: AwsCredentials, private readonly clients: AwsSetupClients = createAwsSetupClients(validateAwsCredentials(credentials))) {
    this.region = credentials.region;
  }

  close() {
    this.clients.destroy?.();
  }

  get receivingSupported() {
    return (sesReceivingRegions as readonly string[]).includes(this.region);
  }

  async account() {
    const result = await this.send<{ SendingEnabled?: boolean; ProductionAccessEnabled?: boolean }>(this.clients.sesv2, new GetAccountCommand({}));
    return { sendingEnabled: result.SendingEnabled === true, productionAccess: result.ProductionAccessEnabled === true };
  }

  /** Adds the domain to SES if needed and returns its verification state and DKIM records. */
  async domainIdentity(domainInput: string, create: boolean): Promise<{
    domain: string; verified: boolean; status: string | null; records: DnsRecordHint[];
    mailFrom: { domain: string | null; status: MailFromStatus | null };
  }> {
    const domain = normalizedDomain(domainInput);
    type Identity = {
      VerificationStatus?: string;
      VerifiedForSendingStatus?: boolean;
      DkimAttributes?: { Tokens?: string[]; SigningHostedZone?: string };
      MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string };
    };
    let identity: Identity | null = null;
    try {
      identity = await this.send<Identity>(this.clients.sesv2, new GetEmailIdentityCommand({ EmailIdentity: domain }));
    } catch (error) {
      if (!(error instanceof AwsSetupError) || error.code !== "NotFoundException" || !create) throw error;
    }
    if (!identity) {
      const created = await this.send<Identity>(this.clients.sesv2, new CreateEmailIdentityCommand({ EmailIdentity: domain }));
      identity = { ...created, VerificationStatus: created.VerifiedForSendingStatus ? "SUCCESS" : "PENDING" };
    }
    const zone = identity.DkimAttributes?.SigningHostedZone ?? "dkim.amazonses.com";
    const records = (identity.DkimAttributes?.Tokens ?? []).map((token) => ({
      type: "CNAME" as const, name: `${token}._domainkey.${domain}`, value: `${token}.${zone}`,
    }));
    const verified = identity.VerificationStatus === "SUCCESS" || identity.VerifiedForSendingStatus === true;
    const mailFromStatus = identity.MailFromAttributes?.MailFromDomainStatus;
    return {
      domain, verified, status: identity.VerificationStatus ?? null, records,
      mailFrom: {
        domain: identity.MailFromAttributes?.MailFromDomain ?? null,
        status: mailFromStatus === "PENDING" || mailFromStatus === "SUCCESS" || mailFromStatus === "FAILED"
          || mailFromStatus === "TEMPORARY_FAILURE" ? mailFromStatus : null,
      },
    };
  }

  async ensureMailFrom(domain: string, mailFromDomain: string): Promise<void> {
    const wanted = normalizedDomain(mailFromDomain);
    const identity = await this.domainIdentity(domain, false);
    if (identity.mailFrom.domain?.toLowerCase().replace(/\.$/, "") === wanted) return;
    await this.send(this.clients.sesv2, new PutEmailIdentityMailFromAttributesCommand({
      EmailIdentity: identity.domain,
      MailFromDomain: wanted,
      BehaviorOnMxFailure: "USE_DEFAULT_VALUE",
    }));
  }

  /** Creates the configuration set and SNS topic used for delivery, bounce, and complaint tracking. */
  async prepareSending(connectionId: string, existing: { eventsTopicArn?: string; configurationSet?: string } = {}) {
    const previous = existing.eventsTopicArn?.match(/:openagentinbox-(delivery-)?events-([a-z\d]{6,12})$/);
    const previousSuffix = previous?.[2];
    const legacy = previous && !previous[1];
    const suffix = previousSuffix ?? suffixFrom(connectionId);
    const setName = legacy ? `openagentinbox-${suffix}` : `openagentinbox-send-email-${suffix}`;
    if (existing.configurationSet && existing.eventsTopicArn && (!previousSuffix || existing.configurationSet !== setName)) {
      return { configurationSet: existing.configurationSet, topicArn: existing.eventsTopicArn };
    }
    const configurationSet = existing.configurationSet ?? setName;
    const topicName = legacy ? `openagentinbox-events-${suffix}` : `openagentinbox-delivery-events-${suffix}`;
    let topicArn = existing.eventsTopicArn ?? await this.createTopic(topicName);
    const allowEventPublishing = async (topicArn: string) => {
      const account = accountFromArn(topicArn);
      const partition = topicArn.split(":")[1]!;
      await this.send(this.clients.sns, new SetTopicAttributesCommand({
        TopicArn: topicArn, AttributeName: "Policy",
        AttributeValue: JSON.stringify({
          Version: "2012-10-17",
          Statement: [{
            Sid: "AllowSesEventPublishing", Effect: "Allow", Principal: { Service: "ses.amazonaws.com" },
            Action: "sns:Publish", Resource: topicArn,
            Condition: { StringEquals: {
              "AWS:SourceAccount": account,
              "AWS:SourceArn": `arn:${partition}:ses:${this.region}:${account}:configuration-set/${configurationSet}`,
            } },
          }],
        }),
      }));
    };
    if (!existing.eventsTopicArn || previousSuffix) {
      try {
        await allowEventPublishing(topicArn);
      } catch (error) {
        if (!previousSuffix || !(error instanceof AwsSetupError)
          || (error.code !== "NotFound" && error.code !== "NotFoundException")) throw error;
        topicArn = await this.createTopic(topicName);
        await allowEventPublishing(topicArn);
      }
    }
    if (!existing.configurationSet || previousSuffix) {
      await this.ignoreExists(() => this.send(this.clients.sesv2, new CreateConfigurationSetCommand({ ConfigurationSetName: configurationSet })));
    }
    const destination = {
      Enabled: true,
      MatchingEventTypes: ["SEND", "REJECT", "BOUNCE", "COMPLAINT", "DELIVERY", "DELIVERY_DELAY", "RENDERING_FAILURE"] as const,
      SnsDestination: { TopicArn: topicArn },
    };
    try {
      await this.send(this.clients.sesv2, new CreateConfigurationSetEventDestinationCommand({
        ConfigurationSetName: configurationSet, EventDestinationName: "openagentinbox", EventDestination: { ...destination, MatchingEventTypes: [...destination.MatchingEventTypes] },
      }));
    } catch (error) {
      if (!(error instanceof AwsSetupError) || error.code !== "AlreadyExistsException") throw error;
      await this.send(this.clients.sesv2, new UpdateConfigurationSetEventDestinationCommand({
        ConfigurationSetName: configurationSet, EventDestinationName: "openagentinbox", EventDestination: { ...destination, MatchingEventTypes: [...destination.MatchingEventTypes] },
      }));
    }
    return { configurationSet, topicArn };
  }

  /** Prepares the account resources shared by all domains receiving on this provider. */
  async prepareReceiving(connectionId: string, existing: { inboundTopicArn?: string; inboundBucket?: string; inboundObjectPrefix?: string } = {}) {
    if (!this.receivingSupported) throw new ValidationError("Amazon SES can't receive email in this region");
    const { inboundTopicArn, inboundBucket, inboundObjectPrefix } = existing;
    if (!inboundTopicArn && (inboundBucket || inboundObjectPrefix)) throw new ValidationError("Enter the SNS topic for the existing SES storage settings");
    const active = await this.send<{ Metadata?: { Name?: string } }>(this.clients.ses, new DescribeActiveReceiptRuleSetCommand({}));
    const ruleSetName = active.Metadata?.Name ?? "openagentinbox-receive-email";
    if (!active.Metadata?.Name) {
      await this.ignoreExists(() => this.send(this.clients.ses, new CreateReceiptRuleSetCommand({ RuleSetName: ruleSetName })));
      await this.send(this.clients.ses, new SetActiveReceiptRuleSetCommand({ RuleSetName: ruleSetName }));
    }
    const previous = inboundTopicArn?.match(/:openagentinbox-(inbound|received-email)-([a-z\d]{6,12})$/);
    const previousSuffix = previous?.[2];
    const prefix = previous?.[1] === "inbound" ? "openagentinbox-inbound" : "openagentinbox-received-email";
    if (inboundTopicArn && (!previousSuffix || inboundObjectPrefix !== "inbound/"
      || inboundBucket !== `${prefix}-${accountFromArn(inboundTopicArn)}-${previousSuffix}`)) {
      // An operator owns these resources, including their storage and access policies.
      return { topicArn: inboundTopicArn, bucket: inboundBucket, objectPrefix: inboundObjectPrefix };
    }
    const suffix = previousSuffix ?? suffixFrom(connectionId);
    const topicArn = await this.createTopic(`${prefix}-${suffix}`);
    const bucket = `${prefix}-${accountFromArn(topicArn)}-${suffix}`.slice(0, 63);
    const objectPrefix = "inbound/";
    await this.ignoreExists(() => this.send(this.clients.s3, new CreateBucketCommand({
      Bucket: bucket,
      CreateBucketConfiguration: this.region === "us-east-1" ? undefined : { LocationConstraint: this.region as BucketLocationConstraint },
    })));
    await this.send(this.clients.s3, new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    }));
    await this.send(this.clients.s3, new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: { Rules: [{ ID: "ExpireInboundMail", Status: "Enabled", Filter: { Prefix: objectPrefix }, Expiration: { Days: 30 } }] },
    }));
    const account = accountFromArn(topicArn);
    const partition = topicArn.split(":")[1]!;
    const ruleArn = `arn:${partition}:ses:${this.region}:${account}:receipt-rule-set/${ruleSetName}:receipt-rule/${receiptRulePrefix(topicArn, suffix)}`;
    const condition = {
      StringEquals: { "AWS:SourceAccount": account },
      ArnLike: { "AWS:SourceArn": [ruleArn, `${ruleArn}-*`] },
    };
    const principal = { Service: "ses.amazonaws.com" };
    await this.send(this.clients.s3, new PutBucketPolicyCommand({
      Bucket: bucket,
      Policy: JSON.stringify({ Version: "2012-10-17", Statement: [{
        Effect: "Allow", Principal: principal, Action: "s3:PutObject", Resource: `arn:${partition}:s3:::${bucket}/${objectPrefix}*`, Condition: condition,
      }] }),
    }));
    await this.send(this.clients.sns, new SetTopicAttributesCommand({
      TopicArn: topicArn, AttributeName: "Policy",
      AttributeValue: JSON.stringify({ Version: "2012-10-17", Statement: [{
        Effect: "Allow", Principal: principal, Action: "sns:Publish", Resource: topicArn, Condition: condition,
      }] }),
    }));
    return { topicArn, bucket, objectPrefix };
  }

  async subscribe(topicArn: string, endpoint: string): Promise<void> {
    if (!endpoint.startsWith("https://")) throw new ValidationError("Amazon SNS needs an HTTPS address");
    await this.send(this.clients.sns, new SubscribeCommand({ TopicArn: topicArn, Protocol: "https", Endpoint: endpoint, ReturnSubscriptionArn: true }));
  }

  /** A separate rule per domain lets concurrent setups share the provider's resources safely. */
  async activateReceiving(connectionId: string, domainInput: string, target: { topicArn: string; bucket?: string; objectPrefix?: string }): Promise<void> {
    const domain = normalizedDomain(domainInput);
    const active = await this.send<{ Metadata?: { Name?: string }; Rules?: ReceiptRule[] }>(this.clients.ses, new DescribeActiveReceiptRuleSetCommand({}));
    const ruleSetName = active.Metadata?.Name;
    if (!ruleSetName) throw new ValidationError("Set up the provider's SES receipt rule set first");
    // Reuse a matching rule, including ones created by an earlier setup or an operator.
    if (active.Rules?.some((rule) => rule.Enabled && (!rule.Recipients?.length || rule.Recipients.some((r) => r.toLowerCase() === domain))
      && rule.Actions?.some(({ S3Action, SNSAction }) =>
      target.bucket ? S3Action?.BucketName === target.bucket && S3Action.TopicArn === target.topicArn
        && (S3Action.ObjectKeyPrefix ?? "") === (target.objectPrefix ?? "") : SNSAction?.TopicArn === target.topicArn))) return;
    const suffix = target.topicArn.match(/:openagentinbox-(?:inbound|received-email)-([a-z\d]{6,12})$/)?.[1] ?? suffixFrom(connectionId);
    const domainSuffix = createHash("sha256").update(domain).digest("hex").slice(0, 20);
    const rule: ReceiptRule = {
      Name: `${receiptRulePrefix(target.topicArn, suffix)}-${domainSuffix}`, Enabled: true, ScanEnabled: true, Recipients: [domain],
      Actions: [target.bucket
        ? { S3Action: { BucketName: target.bucket, ObjectKeyPrefix: target.objectPrefix, TopicArn: target.topicArn } }
        : { SNSAction: { TopicArn: target.topicArn, Encoding: "Base64" } }],
    };
    try {
      await this.send(this.clients.ses, new CreateReceiptRuleCommand({ RuleSetName: ruleSetName, Rule: rule }));
    } catch (error) {
      if (!(error instanceof AwsSetupError) || error.code !== "AlreadyExists") throw error;
      await this.send(this.clients.ses, new UpdateReceiptRuleCommand({ RuleSetName: ruleSetName, Rule: rule }));
    }
  }

  private async createTopic(name: string): Promise<string> {
    const result = await this.send<{ TopicArn?: string }>(this.clients.sns, new CreateTopicCommand({ Name: name }));
    if (!result.TopicArn) throw new AwsSetupError("Amazon SNS returned no topic", undefined, 500);
    return result.TopicArn;
  }

  private async ignoreExists(run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      const code = error instanceof AwsSetupError ? error.code : undefined;
      if (!["AlreadyExists", "AlreadyExistsException", "BucketAlreadyOwnedByYou"].includes(code ?? "")) throw error;
    }
  }

  private async send<T = unknown>(client: Sender, command: unknown): Promise<T> {
    try {
      return await client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) }) as T;
    } catch (error) {
      if (error instanceof AwsSetupError) throw error;
      const details = error as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
      const code = details.Code ?? details.name;
      const message = typeof details.message === "string" && details.message ? details.message : "AWS rejected the request";
      throw new AwsSetupError(message, code, details.$metadata?.httpStatusCode);
    }
  }
}

function accountFromArn(arn: string): string {
  const account = arn.split(":")[4];
  if (!account || !/^\d{12}$/.test(account)) throw new AwsSetupError("Unexpected AWS resource name", undefined, 500);
  return account;
}
