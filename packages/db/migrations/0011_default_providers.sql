ALTER TABLE "provider_connections" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_org_direction_default_unique" ON "provider_connections" USING btree ("organization_id","direction") WHERE "provider_connections"."is_default";
