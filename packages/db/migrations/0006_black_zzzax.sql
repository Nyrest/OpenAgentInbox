CREATE TABLE "api_idempotency" (
	"credential_hash" text NOT NULL,
	"method" text NOT NULL,
	"resource" text NOT NULL,
	"key_hash" text NOT NULL,
	"body_hash" text NOT NULL,
	"status" integer,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_idempotency_credential_hash_method_resource_key_hash_pk" PRIMARY KEY("credential_hash","method","resource","key_hash")
);
--> statement-breakpoint
CREATE INDEX "api_idempotency_expiration_idx" ON "api_idempotency" USING btree ("expires_at");