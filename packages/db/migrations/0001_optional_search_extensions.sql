DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_search;
EXCEPTION
  WHEN feature_not_supported OR undefined_file OR insufficient_privilege THEN
    RAISE NOTICE 'pg_search is unavailable; generated tsvector search remains available';
END
$$;
--> statement-breakpoint
DO $$
DECLARE vector_schema text;
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;

  SELECT n.nspname INTO vector_schema
  FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'vector';

  -- Keep writes portable and allow embedding models with different dimensions.
  -- Later search stages can index by model and the configured dimension.
  EXECUTE format(
    'ALTER TABLE message_embeddings ADD COLUMN search_embedding %I.vector
      GENERATED ALWAYS AS (embedding::%I.vector) STORED',
    vector_schema, vector_schema
  );
EXCEPTION
  WHEN feature_not_supported OR undefined_file OR insufficient_privilege THEN
    RAISE NOTICE 'vector is unavailable; vector queries are disabled';
END
$$;
