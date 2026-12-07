import { aiProviderConfigs, decryptSecret, encryptSecret, member, platformSettings, providerConnections, setupState, type Db } from "@openagentinbox/db";
import {
  providerSettingsInputSchema,
  providerDriverSchema,
  SETUP_STEPS,
  setupStepSchema,
  ValidationError,
  type ActorContext,
  type ProviderSettingsInput,
  type SetupState,
  type SetupStep,
  type SetupStepState,
} from "@openagentinbox/shared";
import type { HostResolver } from "@openagentinbox/shared/ssrf";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import type { AuthzService } from "./authz";
import { ProviderService, setupMailConnectionId, testMailProvider } from "./provider-service";
import {
  resolveProviderSettings, setupStepView, verifyProviderTarget, type ConnectionVerifier,
} from "./provider-settings";

type Env = Record<string, string | undefined>;
type SetupStatuses = Record<string, "completed" | "skipped">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SetupReader = Pick<Db, "select">;
const platformId = "platform";
const settingsKeys = SETUP_STEPS.map(settingsKey);
const enhancedAvatarKey = "system.enhancedAvatar";
const publicUrlKey = "system.publicUrl";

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
  /** Public address providers use to deliver mail and events. Empty clears it. */
  publicUrl: publicUrlSchema.nullable().optional(),
});

function settingsKey(step: SetupStep): string {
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
  env?: Env;
  verifiers?: Partial<Record<SetupStep, ConnectionVerifier>>;
  resolveHostname?: HostResolver;
  request?: SearchServiceOptions["request"];
  initialOrganizationId?: string | null;
}

export type ConnectionTestResult = { status: "unavailable" | "passed" | "failed" };

export class ConfigService {
  private readonly env: Env;
  private readonly verifiers: Partial<Record<SetupStep, ConnectionVerifier>>;
  private readonly resolveHostname?: HostResolver;
  private readonly initialOrganizationId?: string | null;
  private readonly providers: ProviderService;
  private readonly aiProviders: AIProviderSettings;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    options: ConfigServiceOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.verifiers = options.verifiers ?? {};
    this.resolveHostname = options.resolveHostname;
    this.initialOrganizationId = options.initialOrganizationId;
    this.providers = new ProviderService(db, authz, { env: this.env });
    this.aiProviders = new AIProviderSettings(db, authz, {
      env: this.env, resolveHostname: this.resolveHostname, request: options.request,
    });
  }

  async getSetup(actor: ActorContext): Promise<SetupState> {
    await this.authz.requirePlatformAdmin(actor);
    return this.readSetup(this.db, await this.setupOrganization(this.db, actor));
  }

  async getSystemSettings() {
    const rows = await this.db.select({ key: platformSettings.key, value: platformSettings.value }).from(platformSettings)
      .where(inArray(platformSettings.key, [enhancedAvatarKey, publicUrlKey]));
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const envPublicUrl = this.env.PUBLIC_URL?.trim() || null;
    return {
      enhancedAvatar: typeof stored[enhancedAvatarKey] === "boolean" ? stored[enhancedAvatarKey] : true,
      publicUrl: envPublicUrl ?? (typeof stored[publicUrlKey] === "string" ? stored[publicUrlKey] : null),
      publicUrlLocked: envPublicUrl !== null,
    };
  }

  /** The origin vendors use to reach this server: PUBLIC_URL, then the saved setting, then the sign-in origin. */
  async publicOrigin(fallback: string): Promise<string> {
    const { publicUrl } = await this.getSystemSettings();
    try {
      return new URL(publicUrl ?? fallback).origin;
    } catch {
      return new URL(fallback).origin;
    }
  }

  async updateSystemSettings(actor: ActorContext, input: z.input<typeof systemSettingsSchema>) {
    await this.authz.requirePlatformAdmin(actor);
    const parsed = systemSettingsSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid system settings");
    const updatedAt = new Date();
    if (parsed.data.enhancedAvatar !== undefined) {
      const value = parsed.data.enhancedAvatar;
      await this.db.insert(platformSettings).values({ key: enhancedAvatarKey, value, updatedAt })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
    }
    if (parsed.data.publicUrl !== undefined) {
      if (this.env.PUBLIC_URL?.trim()) throw new ValidationError("The public address is set by the server environment");
      if (parsed.data.publicUrl === null) {
        await this.db.delete(platformSettings).where(eq(platformSettings.key, publicUrlKey));
      } else {
        const value = parsed.data.publicUrl;
        await this.db.insert(platformSettings).values({ key: publicUrlKey, value, updatedAt })
          .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
      }
    }
    return this.getSystemSettings();
  }

  /** Startup runs after migrations and administrator bootstrap in both runtime processes. */
  async initialize(): Promise<void> {
    for (const step of SETUP_STEPS) {
      try {
        await this.db.transaction(async (tx) => {
          const statuses = await this.lockSetup(tx);
          const stored = await this.readStoredStep(tx, step);
          const resolved = resolveProviderSettings(step, this.env, stored);
          if (!resolved.envComplete && statuses[step] !== "completed") return;
          if (!resolved.driver || !resolved.effectiveComplete) return;
          const organizationId = this.initialOrganizationId ?? null;
          if (step === "mail" && !organizationId) return;
          const fields = await this.saveRuntimeStep(tx, organizationId, step, resolved, true);
          if (fields.dimensions !== resolved.manual.dimensions) await this.writeStoredStep(tx, step, resolved.driver, fields);
        });
      } catch {
        console.warn(JSON.stringify({ event: "setup.runtime_initialization_failed", step }));
      }
    }
  }

  async saveStep(actor: ActorContext, step: SetupStep, input: ProviderSettingsInput): Promise<SetupState> {
    const key = parseStep(step);
    const settings = parseConfig(input);
    await this.authz.requirePlatformAdmin(actor);
    return this.db.transaction(async (tx) => {
      const statuses = await this.lockSetup(tx);
      await this.authz.requirePlatformAdmin(actor, tx);
      const stored = await this.readStoredStep(tx, key);
      const resolved = resolveProviderSettings(key, this.env, stored, settings);
      if (!resolved.driver || !resolved.effectiveComplete) throw new ValidationError("Provider settings are incomplete");
      const organizationId = await this.setupOrganization(tx, actor);
      const fields = await this.saveRuntimeStep(tx, organizationId, key, resolved, false);
      await this.writeStoredStep(tx, key, resolved.driver, fields);
      await tx.update(setupState).set({ steps: { ...statuses, [key]: "completed" }, updatedAt: new Date() })
        .where(eq(setupState.id, platformId));
      return this.readSetup(tx, organizationId);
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
      return this.readSetup(tx, await this.setupOrganization(tx, actor));
    });
  }

  async testConnection(actor: ActorContext, step: SetupStep, input: ProviderSettingsInput): Promise<ConnectionTestResult> {
    const key = parseStep(step);
    const settings = parseConfig(input);
    await this.authz.requirePlatformAdmin(actor);
    const stored = await this.readStoredStep(this.db, key);
    const resolved = resolveProviderSettings(key, this.env, stored, settings);
    const { driver, effective, effectiveComplete } = resolved;
    if (!driver || !effectiveComplete) throw new ValidationError("Provider settings are incomplete");
    const verify = this.verifiers[key];
    try {
      if (!verify) {
        if (key === "mail") return { status: await testMailProvider(providerDriverSchema.parse(driver), effective) };
        const model = await this.aiProviders.setupModel(key, driver, this.aiConnectionFields(resolved));
        if (key !== "embedding" || effective.dimensions) await this.aiProviders.testSetup(model);
        return { status: "passed" };
      }
      const target = await verifyProviderTarget(effective, this.resolveHostname);
      const outcome = await verify({ step: key, driver, fields: effective, ...(target ? { target } : {}) });
      return { status: outcome ?? "passed" };
    } catch {
      return { status: "failed" };
    }
  }

  private async setupOrganization(db: SetupReader, actor: ActorContext): Promise<string | null> {
    if (this.initialOrganizationId !== undefined) return this.initialOrganizationId;
    if (!actor.userId) return null;
    const [row] = await db.select({ id: member.organizationId }).from(member)
      .where(and(eq(member.userId, actor.userId), eq(member.role, "owner")))
      .orderBy(asc(member.createdAt), asc(member.id)).limit(1);
    return row?.id ?? null;
  }

  private aiConnectionFields(settings: ReturnType<typeof resolveProviderSettings>) {
    const fields = { ...settings.effective };
    if (settings.manual.baseUrl !== fields.baseUrl && !settings.lockedFields.includes("apiKey")) delete fields.apiKey;
    return fields;
  }

  private async saveRuntimeStep(
    tx: Transaction, organizationId: string | null, step: SetupStep,
    settings: ReturnType<typeof resolveProviderSettings>, startup: boolean,
  ): Promise<Record<string, string>> {
    const { driver, manual, effective } = settings;
    if (!driver) throw new ValidationError("Select a supported provider driver");
    if (step === "mail") {
      if (!organizationId) throw new ValidationError("Create a workspace before setting up a mail connection");
      await this.providers.saveSetupConnection(tx, organizationId, providerDriverSchema.parse(driver), manual, effective, startup);
      return manual;
    }
    if (startup) {
      const [existing] = await tx.select({ id: aiProviderConfigs.id }).from(aiProviderConfigs).where(eq(aiProviderConfigs.kind, step)).limit(1);
      if (existing) return manual;
    }
    const fields = { ...manual };
    if (step === "embedding" && !effective.dimensions) {
      const model = await this.aiProviders.setupModel(step, driver, this.aiConnectionFields(settings));
      if (model.kind === "embedding") fields.dimensions = String(model.dimensions);
    }
    const storedFields = { ...effective, ...fields };
    if (!manual.apiKey) delete storedFields.apiKey;
    const storedModel = await this.aiProviders.setupModel(step, driver, storedFields);
    await this.aiProviders.saveSetup(tx, storedModel, startup);
    return fields;
  }

  private async writeStoredStep(tx: Transaction, step: SetupStep, driver: string, fields: Record<string, string>) {
    const value = { encrypted: encryptSecret(JSON.stringify({ driver, fields }), this.env.APP_ENCRYPTION_KEY) };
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
    if (typeof value !== "object") throw new ValidationError("Invalid stored provider configuration");
    return parseConfig(JSON.parse(decryptSecret(value.encrypted, this.env.APP_ENCRYPTION_KEY)));
  }

  private async readStoredStep(db: SetupReader, step: SetupStep): Promise<ProviderSettingsInput> {
    const [existing] = await db.select({ value: platformSettings.value }).from(platformSettings)
      .where(eq(platformSettings.key, settingsKey(step)));
    return existing ? this.decode(existing.value) : {};
  }

  private async readSetup(db: SetupReader, organizationId: string | null): Promise<SetupState> {
    const rows = await db.select({ steps: setupState.steps, key: platformSettings.key, value: platformSettings.value })
      .from(setupState).leftJoin(platformSettings, inArray(platformSettings.key, settingsKeys))
      .where(eq(setupState.id, platformId));
    const statuses = rows[0]?.steps ?? {};
    const [mail] = organizationId ? await db.select({ driver: providerConnections.driver, enabled: providerConnections.enabled })
      .from(providerConnections).where(and(
        eq(providerConnections.organizationId, organizationId), eq(providerConnections.id, setupMailConnectionId(organizationId)),
        isNull(providerConnections.archivedAt),
      )) : [];
    const steps = Object.fromEntries(await Promise.all(SETUP_STEPS.map(async (step) => {
      const stored = rows.find((row) => row.key === settingsKey(step))?.value;
      const selected = resolveProviderSettings(step, this.env, stored == null ? {} : this.decode(stored));
      const { driver } = selected;
      let ready = false;
      if (driver && selected.effectiveComplete) {
        if (step === "mail") {
          ready = !!mail?.enabled && mail.driver === driver;
        } else {
          ready = await this.aiProviders.isSetupActive(step, driver, selected.effective, db);
        }
      }
      return [step, setupStepView(selected, ready, statuses[step])];
    }))) as Record<SetupStep, SetupStepState>;
    return { steps };
  }
}
