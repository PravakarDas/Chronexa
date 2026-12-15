-- 0003: Better Auth rate-limit counters (rateLimit.storage = "database").
-- Additive only: one new table and one index. No existing table, row or
-- migration is changed. Runtime grants: db/provisioning/runtime-privileges.sql.
CREATE TABLE "rate_limit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"count" integer NOT NULL,
	"last_request" bigint NOT NULL,
	CONSTRAINT "rate_limit_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE INDEX "rate_limit_last_request_idx" ON "rate_limit" USING btree ("last_request");