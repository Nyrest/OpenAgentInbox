CREATE TABLE "message_search_documents" (
	"message_id" text PRIMARY KEY NOT NULL,
	"document_text" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, document_text)) STORED,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_provider_configs" ADD COLUMN "dimensions" integer;--> statement-breakpoint
ALTER TABLE "message_embeddings" ADD COLUMN "source_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "message_search_documents" ADD CONSTRAINT "message_search_documents_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_search_documents_vector_idx" ON "message_search_documents" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "message_embedding_config_messages_idx" ON "message_embeddings" USING btree ("ai_provider_config_id","message_id","chunk_index");--> statement-breakpoint
ALTER TABLE "ai_provider_configs" ADD CONSTRAINT "ai_provider_dimensions_check" CHECK ("ai_provider_configs"."dimensions" is null or
    ("ai_provider_configs"."kind" = 'embedding' and "ai_provider_configs"."dimensions" between 1 and 4096));
--> statement-breakpoint
CREATE FUNCTION oai_refresh_message_search_document(target_message_id text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tenant_id text;
  search_text text;
BEGIN
  -- Compute attachments and recipients after taking the shared per-message write lock.
  SELECT organization_id INTO tenant_id FROM messages WHERE id = target_message_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT concat_ws(E'\n',
    left(concat_ws(' ', m.from_address, m.from_name, regexp_replace(m.from_address, '[^[:alnum:]]+', ' ', 'g')), 2048),
    left(coalesce((SELECT string_agg(
      left(concat_ws(' ', r.email, r.name, regexp_replace(r.email, '[^[:alnum:]]+', ' ', 'g')), 512),
      ' ' ORDER BY r.position, r.id
    ) FROM message_recipients r WHERE r.message_id = m.id), m.recipient_search_text), 8192),
    left(m.subject, 2048),
    left(m.text_body, 24576),
    left(regexp_replace(regexp_replace(regexp_replace(
      left(coalesce(m.sanitized_html, m.html_body, ''), 65536),
      '<(script|style)([[:space:]][^>]*)?>.*?</\1[[:space:]]*>', ' ', 'gis'),
      '<[^>]*>', ' ', 'g'), '&(nbsp|amp|lt|gt|quot|#39);', ' ', 'gi'), 24576),
    left((SELECT string_agg(left(concat_ws(' ', a.filename, a.extracted_text), 16384), E'\n' ORDER BY a.id)
      FROM attachments a WHERE a.message_id = m.id), 65536)
  ) INTO search_text
  FROM messages m WHERE m.id = target_message_id;

  INSERT INTO message_search_documents (message_id, document_text)
  VALUES (target_message_id, search_text)
  ON CONFLICT (message_id) DO UPDATE
  SET document_text = excluded.document_text, revision = message_search_documents.revision + 1, updated_at = now()
  WHERE message_search_documents.document_text IS DISTINCT FROM excluded.document_text;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO background_jobs (id, organization_id, job_type, payload, idempotency_key)
  SELECT gen_random_uuid()::text, tenant_id, 'search.index',
    jsonb_build_object('messageId', target_message_id, 'configId', c.id),
    length(c.id)::text || ':' || c.id || target_message_id
  FROM ai_provider_configs c WHERE c.kind = 'embedding' AND c.enabled AND c.dimensions IS NOT NULL
  ON CONFLICT (organization_id, job_type, idempotency_key) DO UPDATE
  SET status = 'pending', attempts = 0, run_at = now(), last_error = NULL, updated_at = now()
  WHERE background_jobs.status IN ('completed', 'failed');
END
$$;
--> statement-breakpoint
CREATE FUNCTION oai_index_message_row()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM oai_refresh_message_search_document(NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION oai_index_message_child()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.message_id IS NOT NULL THEN PERFORM oai_refresh_message_search_document(OLD.message_id); END IF;
  ELSE
    IF TG_OP = 'UPDATE' AND OLD.message_id IS NOT NULL AND OLD.message_id IS DISTINCT FROM NEW.message_id THEN
      PERFORM oai_refresh_message_search_document(OLD.message_id);
    END IF;
    IF NEW.message_id IS NOT NULL THEN PERFORM oai_refresh_message_search_document(NEW.message_id); END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER oai_search_messages
AFTER INSERT OR UPDATE OF from_address, from_name, recipient_search_text, subject, text_body, html_body, sanitized_html ON messages
FOR EACH ROW EXECUTE FUNCTION oai_index_message_row();
--> statement-breakpoint
CREATE TRIGGER oai_search_recipients
AFTER INSERT OR UPDATE OF message_id, email, name, position OR DELETE ON message_recipients
FOR EACH ROW EXECUTE FUNCTION oai_index_message_child();
--> statement-breakpoint
CREATE TRIGGER oai_search_attachments
AFTER INSERT OR UPDATE OF message_id, filename, extracted_text OR DELETE ON attachments
FOR EACH ROW EXECUTE FUNCTION oai_index_message_child();
--> statement-breakpoint
SELECT oai_refresh_message_search_document(id) FROM messages;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_search') THEN
    EXECUTE 'CREATE INDEX message_search_documents_bm25_idx ON message_search_documents
      USING bm25 (message_id, document_text) WITH (key_field = ''message_id'')';
  END IF;
EXCEPTION
  WHEN feature_not_supported OR undefined_object OR insufficient_privilege THEN
    RAISE NOTICE 'ParadeDB BM25 index is unavailable; the generated tsvector index is available';
END
$$;
