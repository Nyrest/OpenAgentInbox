ALTER TYPE "public"."ai_provider_kind" ADD VALUE 'decision';--> statement-breakpoint
ALTER TABLE "ai_provider_configs" ALTER COLUMN "endpoint" DROP NOT NULL;