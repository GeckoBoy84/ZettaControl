-- The first audit log layout was never released and has no Discord server column to backfill from.
DELETE FROM "audit_log";--> statement-breakpoint
ALTER TABLE "audit_log" DROP CONSTRAINT "audit_log_panel_id_panels_id_fk";
--> statement-breakpoint
DROP INDEX "audit_log_panel_idx";--> statement-breakpoint
ALTER TABLE "audit_log" ALTER COLUMN "panel_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_log" ALTER COLUMN "server_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "guild_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "panel_name" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "server_name" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "before" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "after" text;--> statement-breakpoint
CREATE INDEX "audit_log_guild_idx" ON "audit_log" USING btree ("guild_id","created_at");