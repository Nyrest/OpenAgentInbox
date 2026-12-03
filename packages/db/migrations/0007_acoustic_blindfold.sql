ALTER TABLE "inbox_aliases" DROP CONSTRAINT "inbox_aliases_inbox_id_inboxes_id_fk";
--> statement-breakpoint
DROP INDEX "inbox_alias_email_unique";--> statement-breakpoint
DROP INDEX "inbox_email_unique";--> statement-breakpoint
ALTER TABLE "inbox_aliases" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "inbox_aliases" AS a SET "organization_id" = i."organization_id" FROM "inboxes" AS i WHERE a."inbox_id" = i."id";--> statement-breakpoint
ALTER TABLE "inbox_aliases" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_aliases" ADD CONSTRAINT "inbox_alias_org_inbox_fk" FOREIGN KEY ("organization_id","inbox_id") REFERENCES "public"."inboxes"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_alias_org_email_unique" ON "inbox_aliases" USING btree ("organization_id",lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_org_email_unique" ON "inboxes" USING btree ("organization_id",lower("email"));--> statement-breakpoint
CREATE INDEX "inbox_active_inbound_provider_idx" ON "inboxes" USING btree ("organization_id","inbound_provider_id") WHERE "inboxes"."active" and "inboxes"."inbound_provider_id" is not null;
