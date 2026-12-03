import { decryptSecret, encryptSecret, platformSettings, setupState, type Db } from "@openagentinbox/db";
import {
  providerSettingsInputSchema,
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
import { eq, inArray } from "drizzle-orm";
import type { AuthzService } from "./authz";
import {
  resolveProviderSettings, setupStepView, verifyProviderTarget, type ConnectionVerifier,
} from "./provider-settings";

type Env = Record<string, string | undefined>;
type SetupStatuses = Record<string, "completed" | "skipped">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SetupReader = Pick<Db, "select">;
const platformId = "platform";
const settingsKeys = SETUP_STEPS.map(settingsKey);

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
}

export type ConnectionTestResult = { status: "unavailable" | "passed" | "failed" };

export class ConfigService {
  private readonly env: Env;
  private readonly verifiers: Partial<Record<SetupStep, ConnectionVerifier>>;
  private readonly resolveHostname?: HostResolver;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    options: ConfigServiceOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.verifiers = options.verifiers ?? {};
    this.resolveHostname = options.resolveHostname;
  }

  async getSetup(actor: ActorContext): Promise<SetupState> {
    await this.authz.requirePlatformAdmin(actor);
    return this.readSetup(this.db);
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
      const text = JSON.stringify({ driver: resolved.driver, fields: resolved.manual });
      const value = { encrypted: encryptSecret(text, this.env.APP_ENCRYPTION_KEY) };
      const updatedAt = new Date();
      await tx.insert(platformSettings).values({ key: settingsKey(key), value, updatedAt })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
      await tx.update(setupState).set({ steps: { ...statuses, [key]: "completed" }, updatedAt })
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

  async testConnection(actor: ActorContext, step: SetupStep, input: ProviderSettingsInput): Promise<ConnectionTestResult> {
    const key = parseStep(step);
    const settings = parseConfig(input);
    await this.authz.requirePlatformAdmin(actor);
    const stored = await this.readStoredStep(this.db, key);
    const { driver, effective, effectiveComplete } = resolveProviderSettings(key, this.env, stored, settings);
    if (!driver || !effectiveComplete) throw new ValidationError("Provider settings are incomplete");
    const verify = this.verifiers[key];
    if (!verify) return { status: "unavailable" };
    try {
      const target = await verifyProviderTarget(effective, this.resolveHostname);
      const outcome = await verify({ step: key, driver, fields: effective, ...(target ? { target } : {}) });
      return { status: outcome ?? "passed" };
    } catch {
      return { status: "failed" };
    }
  }

  private async lockSetup(tx: Transaction): Promise<SetupStatuses> {
    await tx.insert(setupState).values({ id: platformId, steps: {}, updatedAt: new Date() }).onConflictDoNothing();
    const [current] = await tx.select({ steps: setupState.steps }).from(setupState)
      .where(eq(setupState.id, platformId)).for("update");
    if (!current) throw new Error("Setup state could not be initialized");
    return current.steps;
  }

  private decode(encrypted: string): ProviderSettingsInput {
    return parseConfig(JSON.parse(decryptSecret(encrypted, this.env.APP_ENCRYPTION_KEY)));
  }

  private async readStoredStep(db: SetupReader, step: SetupStep): Promise<ProviderSettingsInput> {
    const [existing] = await db.select({ value: platformSettings.value }).from(platformSettings)
      .where(eq(platformSettings.key, settingsKey(step)));
    return existing ? this.decode(existing.value.encrypted) : {};
  }

  private async readSetup(db: SetupReader): Promise<SetupState> {
    const rows = await db.select({ steps: setupState.steps, key: platformSettings.key, value: platformSettings.value })
      .from(setupState).leftJoin(platformSettings, inArray(platformSettings.key, settingsKeys))
      .where(eq(setupState.id, platformId));
    const statuses = rows[0]?.steps ?? {};
    const steps = Object.fromEntries(SETUP_STEPS.map((step) => {
      const stored = rows.find((row) => row.key === settingsKey(step))?.value;
      const selected = resolveProviderSettings(step, this.env, stored ? this.decode(stored.encrypted) : {});
      return [step, setupStepView(selected, statuses[step])];
    })) as Record<SetupStep, SetupStepState>;
    return { steps };
  }
}
