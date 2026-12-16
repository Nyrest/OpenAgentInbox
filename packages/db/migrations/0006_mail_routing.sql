ALTER TABLE "domains" ADD COLUMN "subaddressing" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "delivered_message_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "subaddress" text;--> statement-breakpoint
CREATE INDEX "message_delivered_header_id_idx" ON "messages" USING btree ("inbox_id","delivered_message_id") WHERE "messages"."delivered_message_id" is not null;