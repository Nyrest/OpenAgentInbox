CREATE TABLE "automation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"automation_id" text NOT NULL,
	"revision" integer NOT NULL,
	"message_id" text,
	"inbox_id" text NOT NULL,
	"status" text NOT NULL,
	"action_results" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automations" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer NOT NULL,
	"inbox_ids" text[],
	"trigger" jsonb NOT NULL,
	"actions" jsonb NOT NULL,
	"stop_processing" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"migrated" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_org_position" UNIQUE("organization_id","position"),
	CONSTRAINT "automation_org_id" UNIQUE("organization_id","id")
);
--> statement-breakpoint
-- Only migrated rules are eligible for jobs queued before this upgrade.
-- Keep rules with missing labels disabled for manual repair.
WITH converted AS (
 SELECT r.*, i.organization_id, l.name AS label_name,
   (SELECT jsonb_agg(jsonb_build_object('type', 'condition', 'field', field,
     'operator', CASE WHEN field = 'subject' THEN 'contains'
                      WHEN pattern LIKE '@%' OR pattern LIKE '*@%' THEN 'domainIs' ELSE 'equals' END,
     'value', CASE WHEN field = 'subject' THEN pattern ELSE regexp_replace(pattern, '^[*]?@', '') END) ORDER BY ord)
    FROM (VALUES (1,'from',r.conditions->>'from'), (2,'anyRecipient',r.conditions->>'recipient'),
          (3,'subject',r.conditions->>'subjectContains')) AS fields(ord,field,pattern)
    WHERE pattern IS NOT NULL) AS children
 FROM inbox_automation_rules r JOIN inboxes i ON i.id = r.inbox_id
 LEFT JOIN labels l ON l.inbox_id = r.inbox_id AND l.id = r.options->>'labelId'
)
INSERT INTO automations (id, organization_id, name, enabled, position, inbox_ids, trigger, actions,
                         migrated, created_at, updated_at)
SELECT id, organization_id, left(name,100), enabled AND (action <> 'label' OR label_name IS NOT NULL),
 row_number() OVER (PARTITION BY organization_id ORDER BY (action='label') DESC, created_at, id) - 1,
 ARRAY[inbox_id],
 CASE WHEN children IS NULL THEN '{"match":"all"}'::jsonb ELSE
   jsonb_build_object('match','conditions','root',jsonb_build_object('type','group','combinator','and','children',children)) END,
 CASE action
   WHEN 'label' THEN jsonb_build_array(jsonb_build_object('id','label','type','addLabels','labelNames',jsonb_build_array(coalesce(label_name, options->>'labelId'))))
   WHEN 'forward' THEN jsonb_build_array(jsonb_build_object('id','forward','type','forward','to',jsonb_build_array(options->>'to')))
   WHEN 'reply' THEN jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
     'id','reply','type','autoReply','text',options->>'text',
     'subject',regexp_replace(options->>'subject', U&'[\0001-\001F\007F-\009F]', ' ', 'g'))))
   ELSE (CASE WHEN options ? 'read' THEN jsonb_build_array(jsonb_build_object('id','read','type','markRead')
     || CASE WHEN options->>'read'='false' THEN '{"value":false}'::jsonb ELSE '{}'::jsonb END) ELSE '[]'::jsonb END)
     || (CASE WHEN options ? 'archive' THEN jsonb_build_array(jsonb_build_object('id','archive','type','archive')
     || CASE WHEN options->>'archive'='false' THEN '{"value":false}'::jsonb ELSE '{}'::jsonb END) ELSE '[]'::jsonb END)
 END, true, created_at, updated_at
FROM converted;
--> statement-breakpoint
DROP TABLE "inbox_automation_rules" CASCADE;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "trashed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "spam_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "envelope_recipient" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "raw_size" integer;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_organization_id_automation_id_automations_organization_id_id_fk" FOREIGN KEY ("organization_id","automation_id") REFERENCES "public"."automations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_organization_id_inbox_id_inboxes_organization_id_id_fk" FOREIGN KEY ("organization_id","inbox_id") REFERENCES "public"."inboxes"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "automation_message_unique" ON "automation_runs" USING btree ("automation_id","message_id") WHERE "automation_runs"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "automation_runs_activity" ON "automation_runs" USING btree ("automation_id","created_at","id");--> statement-breakpoint
DROP TYPE "public"."automation_action";