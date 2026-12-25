ALTER TYPE "public"."schedule_status" ADD VALUE 'unknown';--> statement-breakpoint
ALTER TABLE "outbound_attempts" ADD COLUMN "retry_config_hash" text;--> statement-breakpoint
UPDATE attachments a SET extraction_status = 'failed', updated_at = now()
FROM messages m, background_jobs j
WHERE m.id = a.message_id AND j.organization_id = m.organization_id
  AND j.job_type = 'mail.extract' AND j.status = 'failed'
  AND a.id = j.payload->>'attachmentId' AND a.extraction_status = 'pending';--> statement-breakpoint
-- MIME identifiers can exceed both B-tree and GIN key limits. Queries recheck the original text.
CREATE FUNCTION message_id_digests(text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT ARRAY(SELECT md5(id) FROM unnest($1) AS ids(id))
$$;--> statement-breakpoint
DROP INDEX "message_header_id_idx";--> statement-breakpoint
DROP INDEX "message_delivered_header_id_idx";--> statement-breakpoint
CREATE INDEX "message_header_id_idx" ON "messages" USING btree ("inbox_id",md5("message_id"));--> statement-breakpoint
CREATE INDEX "message_delivered_header_id_idx" ON "messages" USING btree ("inbox_id",md5("delivered_message_id")) WHERE "delivered_message_id" is not null;--> statement-breakpoint
CREATE INDEX "message_in_reply_to_idx" ON "messages" USING btree ("inbox_id",md5("in_reply_to"));--> statement-breakpoint
CREATE INDEX "message_references_idx" ON "messages" USING gin (message_id_digests("references"));
