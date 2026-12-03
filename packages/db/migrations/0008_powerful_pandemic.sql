CREATE TABLE "outbound_send_receipts" (
	"job_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"message_id" text NOT NULL,
	"scheduled_id" text,
	CONSTRAINT "send_receipt_idempotency_unique" UNIQUE("organization_id","idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "outbound_send_receipts" ADD CONSTRAINT "outbound_send_receipts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_terminal_idx" ON "background_jobs" USING btree ("updated_at","id") WHERE "background_jobs"."status" in ('completed', 'failed');--> statement-breakpoint
CREATE INDEX "outbox_published_idx" ON "outbox_events" USING btree ("published_at","id") WHERE "outbox_events"."published_at" is not null;--> statement-breakpoint
CREATE INDEX "webhook_delivery_event_idx" ON "webhook_deliveries" USING btree ("organization_id","event_id");