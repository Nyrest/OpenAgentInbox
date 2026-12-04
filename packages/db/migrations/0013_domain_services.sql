ALTER TABLE "domains" ADD COLUMN "inbound_provider_id" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "outbound_provider_id" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dns_credentials" jsonb;
