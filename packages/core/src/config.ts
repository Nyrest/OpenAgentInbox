import { aiProviderConfigs, decryptSecret, domains, encryptSecret, getPlatformAdminOrganizationId, inboxes, platformSettings, providerConnections, setupState, type Db } from "@openagentinbox/db";
import {
  providerSettingsInputSchema,
  AI_SETUP_STEPS,
  aiSetupStepSchema,
  setupStepSchema,
  ValidationError,
  type ActorContext,
  type ProviderSettingsInput,
  type SetupState,
  type SetupStep,
  type AISetupStep,
} from "@openagentinbox/shared";
import type { HostResolver } from "@openagentinbox/shared/ssrf";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import type { AuthzService } from "./authz";
import { enqueueCloudflareWorkers } from "./cloudflare-worker";
import { publicOriginProblem } from "./provider-setup";
import {
  resolveAIProviderSettings, setupStepView, verifyProviderTarget, type ConnectionVerifier,
} from "./provider-settings";

type SetupStatuses = Record<string, "completed" | "skipped">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SetupReader = Pick<Db, "select">;
const platformId = "platform";
const settingsKeys = AI_SETUP_STEPS.map(settingsKey);
const enhancedAvatarKey = "system.enhancedAvatar";
const publicUrlKey = "system.publicUrl";
export const allowSignUpKey = "system.allowSignUp";

const publicUrlSchema = z.string().trim().max(2048).transform((value, context) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.search && !url.hash
      && (url.pathname === "/" || url.pathname === "")) return url.origin;
  } catch {
    // Reported below.
  }
  context.addIssue({ code: "custom", message: "Enter an address like https://mail.example.com" });
  return z.NEVER;
});

export const systemSettingsSchema = z.strictObject({
  enhancedAvatar: z.boolean().optional(),
  allowSignUp: z.boolean().optional(),
  /** Public address providers use to deliver mail and events. Empty clears it. */
  publicUrl: publicUrlSchema.nullable().optional(),
});

function settingsKey(step: AISetupStep): string {
  return `setup.${step}`;
}

function parseStep(input: unknown): SetupStep {
  const parsed = setupStepSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid setup step");
  return parsed.data;
}

function parseConfig(input: unknown): ProviderSettingsInput {
  const parsed = providerSettingsInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid provider configuration");
  return parsed.data;
}

export interface ConfigServiceOptions {
  encryptionKey?: string;
  verifiers?: Partial<Record<AISetupStep, ConnectionVerifier>>;
  resolveHostname?: HostResolver;
  request?: SearchServiceOptions["request"];
  initialOrganizationId?: string | null;
}

export type ConnectionTestResult = { status: "unavailable" | "passed" | "failed" };

/** Explicit provider checks run in the web process, before the job reaches a worker. */
export async function readPublicOrigin(db: SetupReader, fallback = process.env.BETTER_AUTH_URL) {
  const [setting] = await db.select({ value: platformSettings.value }).from(platformSettings)
    .where(eq(platformSettings.key, publicUrlKey));
  const url = typeof setting?.value === "string" ? setting.value : fallback;
  return url && URL.canParse(url) ? new URL(url).origin : fallback ? new URL(fallback).origin : "";
}

export class ConfigService {
  private readonly encryptionKey?: string;
  private readonly verifiers: Partial<Record<AISetupStep, ConnectionVerifier>>;
  private readonly resolveHostname?: HostResolver;
  private readonly initialOrganizationId: string | null;
  private readonly aiProviders: AIProviderSettings;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    options: ConfigServiceOptions = {},
  ) {
    this.encryptionKey = options.encryptionKey;
    this.verifiers = options.verifiers ?? {};
    this.resolveHostname = options.resolveHostname;
    this.initialOrganizationId = options.initialOrganizationId ?? null;
    this.aiProviders = new AIProviderSettings(db, authz, {
      encryptionKey: this.encryptionKey, resolveHostname: this.resolveHostname, request: options.request,
    });
  }

  async getSetup(actor: ActorContext): Promise<SetupState> {
    await this.authz.requirePlatformAdmin(actor);
    return this.readSetup(this.db);
  }

  async getSystemSettings(db: SetupReader = this.db) {
    const rows = await db.select({ key: platformSettings.key, value: platformSettings.value }).from(platformSettings)
      .where(inArray(platformSettings.key, [enhancedAvatarKey, publicUrlKey, allowSignUpKey]));
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    return {
      enhancedAvatar: typeof stored[enhancedAvatarKey] === "boolean" ? stored[enhancedAvatarKey] : true,
      publicUrl: typeof stored[publicUrlKey] === "string" ? stored[publicUrlKey] : null,
      allowSignUp: stored[allowSignUpKey] === true,
    };
  }

  /** The origin vendors use to reach this server. Defaults to the sign-in origin. */
  async publicOrigin(fallback: string, db: SetupReader = this.db): Promise<string> {
    return readPublicOrigin(db, fallback);
  }

  async updateSystemSettings(actor: ActorContext, input: z.input<typeof systemSettingsSchema>, fallback?: string) {
    await this.authz.requirePlatformAdmin(actor);
    const parsed = systemSettingsSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid system settings");
    const updatedAt = new Date();
    if (parsed.data.enhancedAvatar !== undefined) {
      const value = parsed.data.enhancedAvatar;
      await this.db.insert(platformSettings).values({ key: enhancedAvatarKey, value, updatedAt })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
    }
    if (parsed.data.allowSignUp !== undefined) {
      const value = parsed.data.allowSignUp;
      await this.db.insert(platformSettings).values({ key: allowSignUpKey, value, updatedAt })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
    }
    const value = parsed.data.publicUrl;
    if (value !== undefined) {
      const defaultOrigin = fallback && new URL(fallback).origin;
      await this.db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${publicUrlKey}, 0))`);
        const previous = (await this.getSystemSettings(tx)).publicUrl ?? defaultOrigin;
        if (value === null) {
          await tx.delete(platformSettings).where(eq(platformSettings.key, publicUrlKey));
        } else {
          await tx.insert(platformSettings).values({ key: publicUrlKey, value, updatedAt })
            .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
        }
        const next = value ?? defaultOrigin;
        if (next && next !== previous && !publicOriginProblem(next)) await enqueueCloudflareWorkers(tx, { authorizedOrigin: next });
      });
    }
    return this.getSystemSettings();
  }

  /** Restore a missing AI runtime configuration from a completed setup step. */
  async initialize(): Promise<void> {
    for (const step of AI_SETUP_STEPS) {
      try {
        await this.db.transaction(async (tx) => {
          const statuses = await this.lockSetup(tx);
          if (statuses[step] !== "completed") return;
          const stored = await this.readStoredStep(tx, step);
          const resolved = resolveAIProviderSettings(step, stored);
          if (!resolved.driver || !resolved.complete) return;
          const fields = await this.saveRuntimeStep(tx, step, resolved, true);
          if (fields.dimensions !== resolved.fields.dimensions) await this.writeStoredStep(tx, step, resolved.driver, fields);
        });
      } catch {
        console.warn(JSON.stringify({ event: "setup.runtime_initialization_failed", step }));
      }
    }
  }

  async saveStep(actor: ActorContext, step: AISetupStep, input: ProviderSettingsInput): Promise<SetupState> {
    const key = aiSetupStepSchema.parse(step);
    const settings = parseConfig(input);
    await this.authz.requirePlatformAdmin(actor);
    return this.db.transaction(async (tx) => {
      const statuses = await this.lockSetup(tx);
      await this.authz.requirePlatformAdmin(actor, tx);
      const stored = await this.readStoredStep(tx, key);
      const resolved = resolveAIProviderSettings(key, stored, settings);
      if (!resolved.driver || !resolved.complete) throw new ValidationError("Provider settings are incomplete");
      const fields = await this.saveRuntimeStep(tx, key, resolved, false);
      await this.writeStoredStep(tx, key, resolved.driver, fields);
      await tx.update(setupState).set({ steps: { ...statuses, [key]: "completed" }, updatedAt: new Date() })
        .where(eq(setupState.id, platformId));
      return this.readSetup(tx);
    });
  }

  async skipStep(actor: ActorContext, step: SetupStep): Promise<SetupState> {
    const key = parseStep(step);
    await this.authz.requirePlatformAdmin(actor);
    return this.db.transaction(async (tx) => {
      const statuses = await this.lockSetup(tx);
      await this.authz.requirePlatformAdmin(actor, tx);
      await tx.update(setupState).set({ steps: { ...statuses, [key]: "skipped" }, updatedAt: new Date() })
        .where(eq(setupState.id, platformId));
      return this.readSetup(tx);
    });
  }

  async testConnection(actor: ActorContext, step: AISetupStep, input: ProviderSettingsInput): Promise<ConnectionTestResult> {
    const key = aiSetupStepSchema.parse(step);
    const settings = parseConfig(input);
    await this.authz.requirePlatformAdmin(actor);
    const stored = await this.readStoredStep(this.db, key);
    const { driver, fields, complete } = resolveAIProviderSettings(key, stored, settings);
    if (!driver || !complete) throw new ValidationError("Provider settings are incomplete");
    const verify = this.verifiers[key];
    try {
      if (!verify) {
        const model = await this.aiProviders.setupModel(key, driver, fields);
        if (key !== "embedding" || fields.dimensions) await this.aiProviders.testSetup(model);
        return { status: "passed" };
      }
      const target = await verifyProviderTarget(fields, this.resolveHostname);
      const outcome = await verify({ step: key, driver, fields, ...(target ? { target } : {}) });
      return { status: outcome ?? "passed" };
    } catch {
      return { status: "failed" };
    }
  }

  private async saveRuntimeStep(
    tx: Transaction, step: AISetupStep,
    settings: ReturnType<typeof resolveAIProviderSettings>, startup: boolean,
  ): Promise<Record<string, string>> {
    const { driver, fields } = settings;
    if (!driver) throw new ValidationError("Select a supported provider driver");
    if (startup) {
      const [existing] = await tx.select({ id: aiProviderConfigs.id }).from(aiProviderConfigs).where(eq(aiProviderConfigs.kind, step)).limit(1);
      if (existing) return fields;
    }
    const model = await this.aiProviders.setupModel(step, driver, fields);
    await this.aiProviders.saveSetup(tx, model, startup);
    return model.kind === "embedding" && !fields.dimensions ? { ...fields, dimensions: String(model.dimensions) } : fields;
  }

  private async writeStoredStep(tx: Transaction, step: AISetupStep, driver: string, fields: Record<string, string>) {
    const value = { encrypted: encryptSecret(JSON.stringify({ driver, fields }), this.encryptionKey) };
    const updatedAt = new Date();
    await tx.insert(platformSettings).values({ key: settingsKey(step), value, updatedAt })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
  }

  private async lockSetup(tx: Transaction): Promise<SetupStatuses> {
    await tx.insert(setupState).values({ id: platformId, steps: {}, updatedAt: new Date() }).onConflictDoNothing();
    const [current] = await tx.select({ steps: setupState.steps }).from(setupState)
      .where(eq(setupState.id, platformId)).for("update");
    if (!current) throw new Error("Setup state could not be initialized");
    return current.steps;
  }

  private decode(value: typeof platformSettings.$inferSelect.value): ProviderSettingsInput {
    if (typeof value !== "object" || !("encrypted" in value)) throw new ValidationError("Invalid stored provider configuration");
    return parseConfig(JSON.parse(decryptSecret(value.encrypted, this.encryptionKey)));
  }

  private async readStoredStep(db: SetupReader, step: AISetupStep): Promise<ProviderSettingsInput> {
    const [existing] = await db.select({ value: platformSettings.value }).from(platformSettings)
      .where(eq(platformSettings.key, settingsKey(step)));
    return existing ? this.decode(existing.value) : {};
  }

  private async readSetup(db: SetupReader): Promise<SetupState> {
    const organizationId = this.initialOrganizationId ?? await getPlatformAdminOrganizationId(db);
    const [rows, providers, verifiedDomains, activeInboxes] = await Promise.all([
      db.select({ steps: setupState.steps, key: platformSettings.key, value: platformSettings.value })
        .from(setupState).leftJoin(platformSettings, inArray(platformSettings.key, settingsKeys))
        .where(eq(setupState.id, platformId)),
      organizationId ? db.select({ id: providerConnections.id }).from(providerConnections).where(and(
        eq(providerConnections.organizationId, organizationId), isNull(providerConnections.archivedAt),
      )).limit(1) : [],
      organizationId ? db.select({ id: domains.id }).from(domains).where(and(
        eq(domains.organizationId, organizationId), eq(domains.status, "verified"),
      )).limit(1) : [],
      organizationId ? db.select({ id: inboxes.id }).from(inboxes).where(and(
        eq(inboxes.organizationId, organizationId), eq(inboxes.active, true),
      )).limit(1) : [],
    ]);
    const statuses = rows[0]?.steps ?? {};
    const mail: SetupState["steps"]["mail"] = {
      status: providers.length ? "completed" : statuses.mail === "skipped" ? "skipped" : "pending",
    };
    const readAI = async (step: AISetupStep) => {
      const stored = rows.find((row) => row.key === settingsKey(step))?.value;
      const selected = resolveAIProviderSettings(step, stored == null ? {} : this.decode(stored));
      const { driver, fields, complete } = selected;
      const ready = !!driver && complete && await this.aiProviders.isSetupActive(step, driver, fields, db);
      return setupStepView(selected, ready, statuses[step]);
    };
    const [embedding, reranker] = await Promise.all([readAI("embedding"), readAI("reranker")]);
    return {
      organizationId,
      steps: {
        mail, embedding, reranker,
        domain: { status: verifiedDomains.length ? "completed" : "pending" },
        inbox: { status: activeInboxes.length ? "completed" : "pending" },
      },
    };
  }
}
