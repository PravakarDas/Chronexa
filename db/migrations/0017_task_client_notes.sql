ALTER TABLE "task" ADD COLUMN "client_notes" text;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_client_notes_length_ck" CHECK ("task"."client_notes" is null or length("task"."client_notes") <= 10000);
