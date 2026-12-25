import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, integer, jsonb, pgEnum, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { createdAt, entityId, time, updatedAt, type JsonObject } from "./common";

export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<{ encrypted: string } | boolean | string | { hash: string; createdAt: string }[]>().notNull(),
  updatedAt: updatedAt(),
}, (table) => [
  check("platform_settings_allowed_key", sql`upper(${table.key}) <> 'DATABASE_URL' and left(upper(${table.key}), 3) <> 'S3_'`),
]);

export const setupState = pgTable("setup_state", {
  id: text("id").primaryKey(),
  steps: jsonb("steps").$type<Record<string, "completed" | "skipped">>().default({}).notNull(),
  updatedAt: updatedAt(),
});

export const providerHealth = pgEnum("provider_health", ["unknown", "healthy", "unhealthy"]);

export const providerConnections = pgTable("provider_connections", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  driver: text("driver").notNull(),
  name: text("name").notNull(),
  encryptedConfig: jsonb("encrypted_config").$type<{
    encrypted: string;
    // Non-secret deployment metadata. Never accepted from provider settings input.
    workerVersion?: string;
    workerEndpoint?: string;
    pendingWorkerEndpoint?: string;
    workerIssue?: "worker_customized" | "worker_download_failed" | "worker_upload_failed";
  }>().notNull(),
  capabilities: jsonb("capabilities").$type<JsonObject>().default({}).notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  health: providerHealth("health").default("unknown").notNull(),
  lastHealthCheckAt: time("last_health_check_at"),
  archivedAt: time("archived_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  unique("provider_org_id_unique").on(table.organizationId, table.id),
  uniqueIndex("provider_org_name_unique").on(table.organizationId, table.name).where(sql`${table.archivedAt} is null`),
  check("provider_driver_check", sql`${table.driver} in ('cloudflare', 'resend', 'ses')`),
]);

export const domainStatus = pgEnum("domain_status", ["pending", "verified", "failed"]);

export const domains = pgTable("domains", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  status: domainStatus("status").notNull().default("pending"),
  cloudflareZoneId: text("cloudflare_zone_id"),
  receiveProviderId: text("receive_provider_id"),
  sendProviderId: text("send_provider_id"),
  subaddressing: boolean("subaddressing").notNull().default(true),
  /** Encrypted DNS API credentials the user connected for one-click record setup. Never returned to clients. */
  dnsCredentials: jsonb("dns_credentials").$type<{ encrypted: string }>(),
  lastVerifiedAt: time("last_verified_at"),
  setupDetails: jsonb("setup_details").$type<JsonObject>().default({}).notNull(),
  setupCheckedAt: time("setup_checked_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("domains_org_name_unique").on(table.organizationId, sql`lower(${table.name})`),
  uniqueIndex("domains_verified_name_unique").on(sql`lower(${table.name})`).where(sql`${table.status} = 'verified'`),
  unique("domains_org_id_unique").on(table.organizationId, table.id),
  foreignKey({
    name: "domain_org_receive_provider_fk",
    columns: [table.organizationId, table.receiveProviderId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }).onDelete("restrict"),
  foreignKey({
    name: "domain_org_send_provider_fk",
    columns: [table.organizationId, table.sendProviderId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }).onDelete("restrict"),
]);

export const domainDnsRecords = pgTable("domain_dns_records", {
  id: entityId(),
  domainId: text("domain_id").notNull().references(() => domains.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  name: text("name").notNull(),
  value: text("value").notNull(),
  status: domainStatus("status").notNull().default("pending"),
  details: jsonb("details").$type<JsonObject>().default({}).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [unique("domain_dns_record_unique").on(table.domainId, table.type, table.name, table.value)]);

export const aiProviderKind = pgEnum("ai_provider_kind", ["embedding", "reranker", "decision"]);

export const aiProviderConfigs = pgTable("ai_provider_configs", {
  id: entityId(),
  kind: aiProviderKind("kind").notNull(),
  driver: text("driver").notNull(),
  model: text("model").notNull(),
  endpoint: text("endpoint"),
  dimensions: integer("dimensions"),
  encryptedConfig: jsonb("encrypted_config").$type<{ encrypted: string }>().notNull(),
  enabled: boolean("enabled").default(false).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("ai_provider_enabled_kind_unique").on(table.kind).where(sql`${table.enabled}`),
  check("ai_provider_dimensions_check", sql`${table.dimensions} is null or
    (${table.kind} = 'embedding' and ${table.dimensions} between 1 and 4096)`),
]);
