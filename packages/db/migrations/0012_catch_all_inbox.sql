ALTER TABLE "inboxes" ADD COLUMN "is_catch_all" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_org_catch_all_unique" ON "inboxes" USING btree ("organization_id") WHERE "inboxes"."is_catch_all";
