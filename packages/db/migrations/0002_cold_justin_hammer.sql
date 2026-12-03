ALTER TYPE "public"."message_status" ADD VALUE 'unknown';--> statement-breakpoint
ALTER TABLE "scheduled_messages" DROP CONSTRAINT "schedule_inbox_draft_fk";
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ALTER COLUMN "draft_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "reply_to" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "starred" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN "message_id" text;--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD CONSTRAINT "schedule_inbox_message_fk" FOREIGN KEY ("inbox_id","message_id") REFERENCES "public"."messages"("inbox_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD CONSTRAINT "schedule_inbox_draft_fk" FOREIGN KEY ("inbox_id","draft_id") REFERENCES "public"."drafts"("inbox_id","id") ON DELETE no action ON UPDATE no action;