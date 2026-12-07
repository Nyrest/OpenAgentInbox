import { isIP } from "node:net";
import {
  AwsSetupClient, AwsSetupError, CloudflareSetupClient, cloudflareTokenTemplateUrl,
  generateCloudflareEmailWorker, ProviderError, sesSetupPolicy, validateAwsCredentials,
  type AwsCredentials, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { providerWebhookUrl, type ProviderService } from "./provider-service";

const managers = ["owner", "admin"] as const;
const connection = z.strictObject({ connectionId: z.string().min(1).max(128) });
const awsSetup = connection.extend({ sending: z.boolean(), receiving: z.boolean() })
  .refine(({ sending, receiving }) => sending || receiving);

export type SetupStepResult = {
  id: "worker" | "events" | "storage" | "subscription";
  status: "done" | "failed";
  message?: string;
};

export type ProviderSetupOptions = {
  publicOrigin: () => Promise<string>;
  cloudflareFetch?: ProviderFetch;
  createAwsClient?: (credentials: AwsCredentials) => AwsSetupClient;
};

/** Explains why an origin can't receive vendor webhooks, or returns null when it can. */
export function publicOriginProblem(origin: string): "notHttps" | "notPublic" | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "notPublic";
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host) || !host.includes(".") && !isIP(host)) {
    return "notPublic";
  }
  if (isIP(host)) {
    const v4 = host.split(".").map(Number);
    const isPrivate = isIP(host) === 6
      ? /^(?:::1?|f[cd]|fe80)/.test(host)
      : v4[0] === 10 || v4[0] === 127 || v4[0] === 0 || (v4[0] === 169 && v4[1] === 254)
        || (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) || (v4[0] === 192 && v4[1] === 168)
        || (v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127);
    if (isPrivate) return "notPublic";
  }
  return url.protocol === "https:" ? null : "notHttps";
}

function vendorMessage(error: unknown): string {
  if (error instanceof AppError || error instanceof ProviderError) return error.message;
  return "Something went wrong while talking to the provider";
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Some setup details are missing or invalid");
  return result.data;
}

export class ProviderSetupService {
  constructor(
    private readonly authz: AuthzService,
    private readonly providers: ProviderService,
    private readonly options: ProviderSetupOptions,
  ) {}

  async environment(actor: ActorContext, organizationId: string) {
    await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
    const origin = await this.options.publicOrigin();
    return {
      publicOrigin: origin,
      publicOriginProblem: publicOriginProblem(origin),
      cloudflareTokenUrl: cloudflareTokenTemplateUrl(),
      sesPolicy: JSON.stringify(sesSetupPolicy, null, 2),
    };
  }

  async cloudflareConnect(actor: ActorContext, organizationId: string, input: unknown) {
    const { connectionId } = parse(connection, input);
    const { apiToken, accountId, workerName, webhookSecret } = await this.providers.cloudflareWorkerSettings(actor, organizationId, connectionId);
    const endpoint = providerWebhookUrl(await this.requirePublicOrigin(), connectionId);
    const client = new CloudflareSetupClient(apiToken, this.options.cloudflareFetch);
    try {
      await client.uploadWorker(accountId, workerName, generateCloudflareEmailWorker({ endpoint }), webhookSecret);
      return { connectionId, status: "completed" as const, steps: [{ id: "worker", status: "done" }] satisfies SetupStepResult[] };
    } catch (error) {
      return { connectionId, status: "partial" as const, steps: [{ id: "worker", status: "failed", message: vendorMessage(error) }] satisfies SetupStepResult[] };
    }
  }

  async awsInspect(actor: ActorContext, organizationId: string, input: unknown) {
    const { connectionId } = parse(connection, input);
    const provider = await this.providers.readStoredFields(actor, organizationId, connectionId);
    if (provider.driver !== "ses") throw new NotFoundError();
    let client: AwsSetupClient;
    try {
      client = this.awsClient(provider.fields);
    } catch {
      return { ok: false as const, problem: "invalidKeys" as const };
    }
    try {
      return { ok: true as const, ...await client.account(), receivingSupported: client.receivingSupported };
    } catch (error) {
      if (error instanceof AwsSetupError && error.isPermissionError) return { ok: false as const, problem: "accessDenied" as const };
      return { ok: false as const, problem: "vendor" as const, message: vendorMessage(error) };
    } finally {
      client.close();
    }
  }

  async awsConnect(actor: ActorContext, organizationId: string, input: unknown) {
    const { connectionId, sending, receiving } = parse(awsSetup, input);
    const provider = await this.providers.readStoredFields(actor, organizationId, connectionId);
    if (provider.driver !== "ses") throw new NotFoundError();
    const endpoint = providerWebhookUrl(await this.requirePublicOrigin(), connectionId);
    const client = this.awsClient(provider.fields);
    const steps: SetupStepResult[] = [];
    const subscribe = async (topic: string) => {
      try {
        await client.subscribe(topic, endpoint);
        steps.push({ id: "subscription", status: "done" });
      } catch (error) {
        steps.push({ id: "subscription", status: "failed", message: vendorMessage(error) });
      }
    };
    try {
      if (sending) {
        try {
          const { configurationSet, topicArn } = await client.prepareSending(connectionId, provider.fields);
          await this.providers.update(actor, organizationId, connectionId, {
            fields: { ...(configurationSet && { configurationSet }), eventsTopicArn: topicArn },
          });
          steps.push({ id: "events", status: "done" });
          await subscribe(topicArn);
        } catch (error) {
          steps.push({ id: "events", status: "failed", message: vendorMessage(error) });
        }
      }
      if (receiving) {
        try {
          const { bucket, topicArn, objectPrefix } = await client.prepareReceiving(connectionId, provider.fields);
          await this.providers.update(actor, organizationId, connectionId, {
            fields: { inboundTopicArn: topicArn, ...(bucket && { inboundBucket: bucket }), ...(objectPrefix && { inboundObjectPrefix: objectPrefix }) },
          });
          steps.push({ id: "storage", status: "done" });
          await subscribe(topicArn);
        } catch (error) {
          steps.push({ id: "storage", status: "failed", message: vendorMessage(error) });
        }
      }
    } finally {
      client.close();
    }
    return { connectionId, status: steps.some((step) => step.status === "failed") ? "partial" as const : "completed" as const, steps };
  }

  private awsClient(fields: Record<string, string>) {
    const credentials = validateAwsCredentials({ ...fields, region: fields.region ?? "" });
    return this.options.createAwsClient?.(credentials) ?? new AwsSetupClient(credentials);
  }

  private async requirePublicOrigin(): Promise<string> {
    const origin = await this.options.publicOrigin();
    const problem = publicOriginProblem(origin);
    if (problem) {
      throw new ValidationError(problem === "notHttps"
        ? "Your server address must start with https:// before providers can deliver mail to it"
        : "Your server address isn't reachable from the internet, so providers can't deliver mail to it", { reason: problem });
    }
    return origin;
  }
}
