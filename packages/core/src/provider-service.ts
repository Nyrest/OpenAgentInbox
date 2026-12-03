import { decryptSecret, encryptSecret, providerConnections, type Db } from "@openagentinbox/db";
import {
  createInboundProvider, createOutboundProvider, getInboundCapabilities, getOutboundCapabilities,
} from "@openagentinbox/providers";
import {
  ConflictError, inboundDriverSchema, NotFoundError, outboundDriverSchema, providerSettingsInputSchema,
  ValidationError, type ActorContext,
} from "@openagentinbox/shared";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { resolveProviderSettings } from "./provider-settings";

const directionSchema = z.enum(["inbound", "outbound"]);
const fieldValues = providerSettingsInputSchema.shape.fields.unwrap();
const name = z.string().trim().min(1).max(120);
const managers = ["owner", "admin"] as const;
type Direction = z.infer<typeof directionSchema>;
type StoredProvider = typeof providerConnections.$inferSelect;
type ProviderAdapter = Pick<ReturnType<typeof createInboundProvider> | ReturnType<typeof createOutboundProvider>, "testConnection">;

const createFields = { name, fields: fieldValues, enabled: z.boolean().optional() };
export const createProviderConnectionSchema = z.discriminatedUnion("direction", [
  z.strictObject({ ...createFields, direction: z.literal("inbound"), driver: inboundDriverSchema }),
  z.strictObject({ ...createFields, direction: z.literal("outbound"), driver: outboundDriverSchema }),
]);
export const updateProviderConnectionSchema = z.strictObject({
  name: name.optional(), fields: fieldValues.optional(), enabled: z.boolean().optional(),
}).refine((input) => Object.keys(input).length > 0);
export const testProviderConnectionSchema = z.strictObject({
  direction: directionSchema.optional(), driver: z.string().min(1).max(60).optional(), fields: fieldValues.optional(),
});
const encryptedProviderSettings = z.strictObject({
  organizationId: z.string(), direction: directionSchema, driver: z.string(), fields: fieldValues,
});

export type ProviderServiceOptions = {
  env?: Record<string, string | undefined>;
  createInbound?: (driver: z.infer<typeof inboundDriverSchema>, fields: Record<string, string>) => ProviderAdapter;
  createOutbound?: (driver: z.infer<typeof outboundDriverSchema>, fields: Record<string, string>) => ProviderAdapter;
};

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid provider settings");
  return result.data;
}

function resolveSettings(direction: Direction, driver: string, stored: Record<string, string>, input?: Record<string, string>) {
  // Setup environment variables apply to platform setup. Each organization owns its named connection credentials.
  const settings = resolveProviderSettings(direction, {}, { driver, fields: stored }, { driver, fields: input });
  if (!settings.effectiveComplete) throw new ValidationError("Provider settings are incomplete");
  if (driver === "ses" && (!settings.effective.accessKeyId || !settings.effective.secretAccessKey)) {
    throw new ValidationError("Organization SES connections require explicit AWS credentials");
  }
  return settings;
}

function capabilities(direction: Direction, driver: string, fields: Record<string, string>) {
  return direction === "inbound"
    ? getInboundCapabilities(parseInput(inboundDriverSchema, driver), fields)
    : getOutboundCapabilities(parseInput(outboundDriverSchema, driver), fields);
}

function sqlCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  return "cause" in error && error.cause !== error ? sqlCode(error.cause) : undefined;
}

export class ProviderService {
  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly options: ProviderServiceOptions = {},
  ) {}

  async list(actor: ActorContext, organizationId: string) {
    await this.authorize(actor, organizationId);
    const rows = await this.db.select().from(providerConnections)
      .where(eq(providerConnections.organizationId, organizationId))
      .orderBy(providerConnections.direction, providerConnections.name, providerConnections.id);
    return rows.map((row) => this.view(row));
  }

  async get(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    return this.view(await this.load(organizationId, providerId));
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createProviderConnectionSchema>) {
    await this.authorize(actor, organizationId);
    const settings = parseInput(createProviderConnectionSchema, input);
    const { effective } = resolveSettings(settings.direction, settings.driver, {}, settings.fields);
    const [row] = await this.db.insert(providerConnections).values({
      organizationId, direction: settings.direction, driver: settings.driver, enabled: settings.enabled,
      name: settings.name, encryptedConfig: this.encrypt(organizationId, settings.direction, settings.driver, effective),
      capabilities: capabilities(settings.direction, settings.driver, effective),
    }).onConflictDoNothing().returning();
    if (!row) throw new ConflictError("Provider name is already in use");
    return this.view(row);
  }

  async update(actor: ActorContext, organizationId: string, providerId: string, input: z.input<typeof updateProviderConnectionSchema>) {
    await this.authorize(actor, organizationId);
    const changes = parseInput(updateProviderConnectionSchema, input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
        const [row] = await tx.select().from(providerConnections).where(this.scope(organizationId, providerId)).for("update");
        if (!row) throw new NotFoundError();
        const { effective } = resolveSettings(row.direction, row.driver, this.readFields(row), changes.fields);
        const configUpdate = changes.fields ? {
          encryptedConfig: this.encrypt(organizationId, row.direction, row.driver, effective),
          capabilities: capabilities(row.direction, row.driver, effective),
          health: "unknown" as const, lastHealthCheckAt: null,
        } : {};
        const [updated] = await tx.update(providerConnections).set({
          ...configUpdate, name: changes.name, enabled: changes.enabled, updatedAt: new Date(),
        }).where(this.scope(organizationId, providerId)).returning();
        if (!updated) throw new NotFoundError();
        return this.view(updated);
      });
    } catch (error) {
      if (sqlCode(error) === "23505") throw new ConflictError("Provider name is already in use");
      throw error;
    }
  }

  async remove(actor: ActorContext, organizationId: string, providerId: string): Promise<void> {
    await this.authorize(actor, organizationId);
    try {
      const removed = await this.db.delete(providerConnections).where(this.scope(organizationId, providerId)).returning({ id: providerConnections.id });
      if (!removed.length) throw new NotFoundError();
    } catch (error) {
      if (sqlCode(error) === "23503") throw new ConflictError("Provider is in use and can be disabled instead");
      throw error;
    }
  }

  async testConnection(
    actor: ActorContext, organizationId: string, input: z.input<typeof testProviderConnectionSchema>, providerId?: string,
  ): Promise<{ status: "passed" | "failed" | "unavailable" }> {
    await this.authorize(actor, organizationId);
    const candidate = parseInput(testProviderConnectionSchema, input);
    const existing = providerId ? await this.load(organizationId, providerId) : undefined;
    if ((existing && candidate.direction && existing.direction !== candidate.direction)
      || (existing && candidate.driver && existing.driver !== candidate.driver)) {
      throw new ValidationError("Provider type is fixed for this connection");
    }
    const direction = existing?.direction ?? candidate.direction;
    const driver = existing?.driver ?? candidate.driver;
    if (!direction || !driver) throw new ValidationError("Select a provider to test");
    const { effective } = resolveSettings(direction, driver, existing ? this.readFields(existing) : {}, candidate.fields);
    if (direction === "inbound" && driver === "cloudflare") {
      // Only the configured Email Worker can initiate a delivery to this webhook.
      return { status: "unavailable" };
    }
    const startedAt = new Date();
    let status: "passed" | "failed" = "passed";
    try {
      const adapter = direction === "inbound"
        ? (this.options.createInbound ?? createInboundProvider)(parseInput(inboundDriverSchema, driver), effective)
        : (this.options.createOutbound ?? createOutboundProvider)(parseInput(outboundDriverSchema, driver), effective);
      await adapter.testConnection();
    } catch {
      status = "failed";
    }
    if (existing && !Object.keys(candidate.fields ?? {}).length) {
      await this.db.update(providerConnections).set({
        health: status === "passed" ? "healthy" : "unhealthy", lastHealthCheckAt: new Date(),
      }).where(and(
        this.scope(organizationId, existing.id),
        eq(sql`${providerConnections.encryptedConfig}->>'encrypted'`, existing.encryptedConfig.encrypted),
        or(isNull(providerConnections.lastHealthCheckAt), lt(providerConnections.lastHealthCheckAt, startedAt)),
      ));
    }
    return { status };
  }

  /** Trusted worker entry point. The caller scopes the provider using its persisted organization and job direction. */
  async getRuntimeConnection(organizationId: string, providerId: string, direction: Direction) {
    const row = await this.load(organizationId, providerId);
    if (!row.enabled || row.direction !== direction) throw new NotFoundError();
    const fields = resolveSettings(row.direction, row.driver, this.readFields(row)).effective;
    const base = { id: row.id, organizationId, fields };
    return row.direction === "inbound"
      ? { ...base, direction: row.direction, driver: inboundDriverSchema.parse(row.driver), capabilities: getInboundCapabilities(inboundDriverSchema.parse(row.driver), fields) }
      : { ...base, direction: row.direction, driver: outboundDriverSchema.parse(row.driver), capabilities: getOutboundCapabilities(outboundDriverSchema.parse(row.driver), fields) };
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
  }

  private scope(organizationId: string, providerId: string) {
    return and(eq(providerConnections.organizationId, organizationId), eq(providerConnections.id, providerId));
  }

  private async load(organizationId: string, providerId: string): Promise<StoredProvider> {
    const [row] = await this.db.select().from(providerConnections).where(this.scope(organizationId, providerId));
    if (!row) throw new NotFoundError();
    return row;
  }

  private encrypt(organizationId: string, direction: Direction, driver: string, fields: Record<string, string>) {
    return { encrypted: encryptSecret(JSON.stringify({ organizationId, direction, driver, fields }), this.options.env?.APP_ENCRYPTION_KEY) };
  }

  private readFields(row: StoredProvider): Record<string, string> {
    const stored = encryptedProviderSettings.parse(JSON.parse(decryptSecret(row.encryptedConfig.encrypted, this.options.env?.APP_ENCRYPTION_KEY)));
    if (stored.organizationId !== row.organizationId || stored.direction !== row.direction || stored.driver !== row.driver) {
      throw new Error("Invalid provider configuration binding");
    }
    return stored.fields;
  }

  private view(row: StoredProvider) {
    const { encryptedConfig: _encrypted, capabilities: _cached, ...publicRow } = row;
    const { publicFields, secretFields, effective } = resolveSettings(row.direction, row.driver, this.readFields(row));
    return {
      ...publicRow, fields: publicFields, configuredSecretFields: secretFields,
      capabilities: capabilities(row.direction, row.driver, effective),
    };
  }
}
