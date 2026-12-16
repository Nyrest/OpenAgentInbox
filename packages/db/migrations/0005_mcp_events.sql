CREATE TABLE "event_positions" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"head" bigint NOT NULL,
	"removed_through" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_event_streams" (
	"id" text PRIMARY KEY NOT NULL,
	"principal" text NOT NULL,
	"request_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_stream_request_unique" UNIQUE("principal","request_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_event_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"principal" text NOT NULL,
	"credential_id" text NOT NULL,
	"credential" text NOT NULL,
	"name" text NOT NULL,
	"filters" jsonb NOT NULL,
	"target_url" text NOT NULL,
	"encrypted_signing_secret" text NOT NULL,
	"previous_secret" text,
	"rotate_until" timestamp with time zone,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"position" bigint NOT NULL,
	"generation" text NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"last_response_status" integer
);
--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "position" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "event_positions" ADD CONSTRAINT "event_positions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_event_subscriptions" ADD CONSTRAINT "mcp_event_subscriptions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_stream_expiry_idx" ON "mcp_event_streams" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mcp_event_owner_idx" ON "mcp_event_subscriptions" USING btree ("principal","expires_at");--> statement-breakpoint
CREATE INDEX "mcp_event_dispatch_idx" ON "mcp_event_subscriptions" USING btree ("organization_id","position") WHERE "mcp_event_subscriptions"."revoked_at" is null;--> statement-breakpoint
-- Backfill before installing the uniqueness constraint. Future positions follow
-- commit order, even for late provider reports with older occurrence times.
WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY organization_id ORDER BY occurred_at, id) AS ordinal
  FROM outbox_events
)
UPDATE outbox_events SET position = ranked.ordinal FROM ranked WHERE outbox_events.id = ranked.id;
--> statement-breakpoint
INSERT INTO event_positions (organization_id, head)
SELECT organization_id, max(position) FROM outbox_events GROUP BY organization_id;
--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_org_position_unique" UNIQUE("organization_id","position");
--> statement-breakpoint
CREATE FUNCTION assign_event_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE event_positions SET removed_through = greatest(removed_through, OLD.position)
    WHERE organization_id = OLD.organization_id
      -- An organization cascade removes the counter too. Updating it after
      -- the parent disappeared would violate its foreign key.
      AND EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id);
    RETURN OLD;
  END IF;
  INSERT INTO event_positions (organization_id, head) VALUES (NEW.organization_id, 1)
  ON CONFLICT (organization_id) DO UPDATE SET head = event_positions.head + 1
  RETURNING head INTO NEW.position;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER outbox_assign_position BEFORE INSERT OR DELETE ON outbox_events
FOR EACH ROW EXECUTE FUNCTION assign_event_position();
