CREATE TABLE "applicants" (
	"id" text PRIMARY KEY NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"phone" text NOT NULL,
	"whatsapp_opt_in" boolean DEFAULT false NOT NULL,
	"district_prefs" jsonb NOT NULL,
	"department_prefs" jsonb NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"fee_waiver" boolean DEFAULT false NOT NULL,
	"fee_status" text DEFAULT 'UNPAID' NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"photo_key" text DEFAULT '' NOT NULL,
	"photo_version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "applicants_roll_no_unique" UNIQUE("roll_no")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"destination" text NOT NULL,
	"type" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"payload" jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_message_id_unique" UNIQUE("message_id")
);
--> statement-breakpoint
CREATE TABLE "processed_messages" (
	"consumer" text NOT NULL,
	"message_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "staff_users" (
	"username" text PRIMARY KEY NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"department_code" text,
	"hub_code" text
);
--> statement-breakpoint
CREATE INDEX "applicants_applied_at_idx" ON "applicants" USING btree ("applied_at");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;