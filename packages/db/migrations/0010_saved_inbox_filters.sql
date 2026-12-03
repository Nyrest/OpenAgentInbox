CREATE TABLE "inbox_filters" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_filters_name_check" CHECK (char_length(trim("inbox_filters"."name")) between 1 and 80),
	CONSTRAINT "inbox_filters_criteria_check" CHECK (jsonb_typeof("inbox_filters"."criteria") = 'object' and "inbox_filters"."criteria" <> '{}'::jsonb)
);
--> statement-breakpoint
ALTER TABLE "inbox_filters" ADD CONSTRAINT "inbox_filters_membership_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."member"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_filters_owner_name_unique" ON "inbox_filters" USING btree ("organization_id","user_id",lower("name"));