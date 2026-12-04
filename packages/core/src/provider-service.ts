import { isIP } from "node:net";
import { decryptSecret, encryptSecret, inboxes, organization, providerConnections, type Db } from "@openagentinbox/db";
import {
  createInboundProvider, createOutboundProvider, getInboundCapabilities, getOutboundCapabilities,
} from "@openagentinbox/providers";
import {
  ConflictError, inboundDriverSchema, NotFoundError, outboundDriverSchema, providerSettingsInputSchema,
  ValidationError, type ActorContext,
} from "@openagentinbox/shared";
import { and, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { resolveProviderSettings } from "./provider-settings";

const directionSchema = z.enum(["inbound", "outbound"]);
const fieldValues = providerSettingsInputSchema.shape.fields.unwrap();
const name = z.string().trim().min(1).max(120);
const managers = ["owner", "admin"] as const;
type Direction = z.infer<typeof directionSchema>;
type StoredProvider = typeof providerConnections.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ProviderAdapter = Pick<ReturnType<typeof createInboundProvider> | ReturnType<typeof createOutboundProvider>, "testConnection">;

const createFields = { name, fields: fieldValues, enabled: z.boolean().optional(), isDefault: z.boolean().optional() };
export const createProviderConnectionSchema = z.discriminatedUnion("direction", [
  z.strictObject({ ...createFields, direction: z.literal("inbound"), driver: inboundDriverSchema }),
  z.strictObject({ ...createFields, direction: z.literal("outbound"), driver: outboundDriverSchema }),
]);
export const updateProviderConnectionSchema = z.strictObject({
  name: name.optional(), fields: fieldValues.optional(), enabled: z.boolean().optional(), isDefault: z.boolean().optional(),
}).refine((input) => Object.keys(input).length > 0);
export const testProviderConnectionSchema = z.strictObject({
  direction: directionSchema.optional(), driver: z.string().min(1).max(60).optional(), fields: fieldValues.optional(),
});
const encryptedProviderSettings = z.strictObject({
  organizationId: z.string(), direction: directionSchema, driver: z.string(), fields: fieldValues,
});

export type ProviderServiceOptions = {
  env?: Record<string, string | undefined>;
  setupOrganizationId?: string | null;
  createInbound?: (driver: z.infer<typeof inboundDriverSchema>, fields: Record<string, string>) => ProviderAdapter;
  createOutbound?: (driver: z.infer<typeof outboundDriverSchema>, fields: Record<string, string>) => ProviderAdapter;
};

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid provider settings");
  return result.data;
}

export function setupMailConnectionId(organizationId: string, direction: Direction, driver: string) {
  return `setup-${direction}-${driver}-${organizationId}`;
}

function isSetupConnection(row: StoredProvider) {
  return row.id === setupMailConnectionId(row.organizationId, row.direction, row.driver);
}

function pollingMailboxKey(driver: string, fields: Record<string, string>) {
  if (driver !== "imap" && driver !== "pop3") return null;
  const host = fields.host!.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const hostname = isIP(host) === 6 ? new URL(`https://[${host}]`).hostname : host;
  const folder = fields.mailbox ?? "INBOX";
  return JSON.stringify([hostname, Number(fields.port), fields.username, /^inbox$/i.test(folder) ? "INBOX" : folder]);
}

function resolveSettings(
  direction: Direction, driver: string, stored: Record<string, string>, input?: Record<string, string>,
  env?: Record<string, string | undefined>,
) {
  const settings = resolveProviderSettings(direction, env ?? {}, { driver, fields: stored }, { driver, fields: input });
  if (!settings.effectiveComplete) throw new ValidationError("Provider settings are incomplete");
  if (driver === "ses" && !env && (!settings.effective.accessKeyId || !settings.effective.secretAccessKey)) {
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
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
      await this.assertExclusiveMailbox(tx, organizationId, settings.driver, effective);
      const [existingDefault] = await tx.select({ id: providerConnections.id }).from(providerConnections).where(and(
        eq(providerConnections.organizationId, organizationId),
        eq(providerConnections.direction, settings.direction),
        eq(providerConnections.isDefault, true),
      ));
      const makeDefault = settings.isDefault === true
        || (settings.isDefault !== false && settings.enabled !== false && !existingDefault);
      if (makeDefault && existingDefault) {
        await tx.update(providerConnections).set({ isDefault: false, updatedAt: new Date() }).where(and(
          eq(providerConnections.organizationId, organizationId),
          eq(providerConnections.direction, settings.direction),
          eq(providerConnections.isDefault, true),
        ));
      }
      const [row] = await tx.insert(providerConnections).values({
        organizationId, direction: settings.direction, driver: settings.driver, enabled: settings.enabled,
        isDefault: makeDefault, name: settings.name,
        encryptedConfig: this.encrypt(organizationId, settings.direction, settings.driver, effective),
        capabilities: capabilities(settings.direction, settings.driver, effective),
      }).onConflictDoNothing().returning();
      if (!row) throw new ConflictError("Provider name is already in use");
      return this.view(row);
    });
  }

  /** Called by the platform setup transaction after selecting the bootstrap organization. */
  async saveSetupConnection(
    tx: Transaction, organizationId: string, direction: Direction, driver: string,
    manual: Record<string, string>, effective: Record<string, string>, startup: boolean,
  ) {
    const id = setupMailConnectionId(organizationId, direction, driver);
    await this.lockOrganization(tx, organizationId);
    const [current] = await tx.select().from(providerConnections).where(this.scope(organizationId, id)).for("update");
    if (current?.driver === driver && (current.enabled || startup) && JSON.stringify(this.readFields(current)) === JSON.stringify(manual)) return;
    await this.assertExclusiveMailbox(tx, organizationId, driver, effective, id);
    const values = {
      driver, enabled: true, encryptedConfig: this.encrypt(organizationId, direction, driver, manual),
      capabilities: capabilities(direction, driver, effective), health: "unknown" as const,
      lastHealthCheckAt: null, updatedAt: new Date(),
    };
    if (current) {
      await tx.update(providerConnections).set(values).where(this.scope(organizationId, id));
    } else {
      const [existingDefault] = await tx.select({ id: providerConnections.id }).from(providerConnections).where(and(
        eq(providerConnections.organizationId, organizationId),
        eq(providerConnections.direction, direction),
        eq(providerConnections.isDefault, true),
      ));
      const isDefault = !existingDefault;
      const name = `Setup ${driver.toUpperCase()}`;
      const [created] = await tx.insert(providerConnections).values({ ...values, id, organizationId, direction, name, isDefault })
        .onConflictDoNothing().returning({ id: providerConnections.id });
      if (!created) await tx.insert(providerConnections).values({
        ...values, id, organizationId, direction, isDefault, name: `${name} (${crypto.randomUUID().slice(0, 8)})`,
      });
    }
  }

  async update(actor: ActorContext, organizationId: string, providerId: string, input: z.input<typeof updateProviderConnectionSchema>) {
    await this.authorize(actor, organizationId);
    const changes = parseInput(updateProviderConnectionSchema, input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.lockOrganization(tx, organizationId);
        await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
        const [row] = await tx.select().from(providerConnections).where(this.scope(organizationId, providerId)).for("update");
        if (!row) throw new NotFoundError();
        if (isSetupConnection(row) && changes.fields) throw new ValidationError("Change this connection in the setup guide");
        const { effective } = this.resolveConnection(row, changes.fields);
        if (changes.fields || changes.enabled === true) await this.assertExclusiveMailbox(tx, organizationId, row.driver, effective, row.id);
        const configUpdate = changes.fields ? {
          encryptedConfig: this.encrypt(organizationId, row.direction, row.driver, effective),
          capabilities: capabilities(row.direction, row.driver, effective),
          health: "unknown" as const, lastHealthCheckAt: null,
        } : {};
        if (changes.isDefault === true) {
          await tx.update(providerConnections).set({ isDefault: false, updatedAt: new Date() }).where(and(
            eq(providerConnections.organizationId, organizationId),
            eq(providerConnections.direction, row.direction),
            eq(providerConnections.isDefault, true),
            ne(providerConnections.id, row.id),
          ));
        }
        const [updated] = await tx.update(providerConnections).set({
          ...configUpdate, name: changes.name, enabled: changes.enabled, isDefault: changes.isDefault, updatedAt: new Date(),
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
      await this.db.transaction(async (tx) => {
        await this.lockOrganization(tx, organizationId);
        const [removed] = await tx.delete(providerConnections).where(this.scope(organizationId, providerId))
          .returning({ id: providerConnections.id, direction: providerConnections.direction, isDefault: providerConnections.isDefault });
        if (!removed) throw new NotFoundError();
        if (removed.isDefault) {
          const [replacement] = await tx.select({ id: providerConnections.id }).from(providerConnections).where(and(
            eq(providerConnections.organizationId, organizationId),
            eq(providerConnections.direction, removed.direction),
            eq(providerConnections.enabled, true),
          )).orderBy(providerConnections.createdAt, providerConnections.id).limit(1);
          if (replacement) {
            await tx.update(providerConnections).set({ isDefault: true, updatedAt: new Date() })
              .where(this.scope(organizationId, replacement.id));
          }
        }
      });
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
    const { effective } = existing ? this.resolveConnection(existing, candidate.fields)
      : resolveSettings(direction, driver, {}, candidate.fields);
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

  /** Server-side only: stored settings, including secrets, for guided setup repairs. Never return these to a client. */
  async readStoredFields(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    const row = await this.load(organizationId, providerId);
    return { direction: row.direction, driver: row.driver, fields: this.readFields(row) };
  }

  /**
   * Trusted server entry point for guided domain setup: effective settings (including secrets) of a connection.
   * The caller must authorize the actor for the organization first and must never return these fields to a client.
   */
  async readConnectionSettings(organizationId: string, providerId: string) {
    const row = await this.load(organizationId, providerId);
    return { id: row.id, name: row.name, direction: row.direction, driver: row.driver, enabled: row.enabled, fields: this.resolveConnection(row).effective };
  }

  /** Trusted worker entry point. The caller scopes the provider using its persisted organization and job direction. */
  async getRuntimeConnection(organizationId: string, providerId: string, direction: Direction) {
    const row = await this.load(organizationId, providerId);
    if (!row.enabled || row.direction !== direction) throw new NotFoundError();
    const fields = this.resolveConnection(row).effective;
    if (direction === "inbound") await this.assertExclusiveMailbox(this.db, organizationId, row.driver, fields, row.id, true);
    const base = { id: row.id, organizationId, fields };
    return row.direction === "inbound"
      ? { ...base, direction: row.direction, driver: inboundDriverSchema.parse(row.driver), capabilities: getInboundCapabilities(inboundDriverSchema.parse(row.driver), fields) }
      : { ...base, direction: row.direction, driver: outboundDriverSchema.parse(row.driver), capabilities: getOutboundCapabilities(outboundDriverSchema.parse(row.driver), fields) };
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
  }

  private async lockOrganization(tx: Transaction, organizationId: string) {
    const [row] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, organizationId)).for("update");
    if (!row) throw new NotFoundError();
  }

  private async assertExclusiveMailbox(
    db: Pick<Db, "select">, organizationId: string, driver: string, fields: Record<string, string>,
    connectionId?: string, activeOnly = false,
  ) {
    const key = pollingMailboxKey(driver, fields);
    if (!key) return;
    const scope = and(eq(providerConnections.organizationId, organizationId), eq(providerConnections.direction, "inbound"),
      eq(providerConnections.driver, driver), connectionId ? ne(providerConnections.id, connectionId) : undefined);
    const query = db.select({ connection: providerConnections }).from(providerConnections);
    const others = activeOnly ? await query.innerJoin(inboxes, and(eq(inboxes.organizationId, providerConnections.organizationId),
      eq(inboxes.inboundProviderId, providerConnections.id), eq(inboxes.active, true)))
      .where(and(scope, eq(providerConnections.enabled, true))) : await query.where(scope);
    const conflict = others.some(({ connection }) => {
      try {
        return pollingMailboxKey(driver, this.resolveConnection(connection).effective) === key;
      } catch {
        // A connection with unreadable or incomplete settings cannot poll mail.
        return false;
      }
    });
    if (conflict) throw new ConflictError("This mailbox is already configured in the workspace");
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

  private resolveConnection(row: StoredProvider, input?: Record<string, string>) {
    const fields = this.readFields(row);
    return resolveSettings(row.direction, row.driver, fields, input, this.connectionEnv(row, fields));
  }

  private connectionEnv(row: StoredProvider, fields: Record<string, string>) {
    if (!isSetupConnection(row)) return undefined;
    if (this.options.setupOrganizationId !== undefined && this.options.setupOrganizationId !== row.organizationId) return {};
    const env = this.options.env ?? process.env;
    const selected = resolveProviderSettings(row.direction, env, { driver: row.driver, fields });
    return selected.driver === row.driver ? env : {};
  }

  private view(row: StoredProvider) {
    const { encryptedConfig: _encrypted, capabilities: _cached, ...publicRow } = row;
    const fields = this.readFields(row);
    const env = this.connectionEnv(row, fields) ?? {};
    const { publicFields, secretFields, effective, effectiveComplete } = resolveProviderSettings(
      row.direction, env, { driver: row.driver, fields },
    );
    return {
      ...publicRow, enabled: row.enabled && effectiveComplete, fields: publicFields, configuredSecretFields: secretFields,
      capabilities: capabilities(row.direction, row.driver, effective),
    };
  }
}
