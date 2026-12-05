CREATE TABLE "admit_status" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"card_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"queued_seq" bigint NOT NULL,
	"urgent" boolean NOT NULL,
	"centre_code" text NOT NULL,
	"centre_name" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"pdf_key" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_validity" (
	"card_id" text PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"centre_code" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL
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
CREATE TABLE "people" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	CONSTRAINT "people_roll_no_unique" UNIQUE("roll_no")
);
--> statement-breakpoint
CREATE TABLE "processed_messages" (
	"consumer" text NOT NULL,
	"message_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "results" (
	"revision_no" integer NOT NULL,
	"roll_no" text NOT NULL,
	"rank" integer NOT NULL,
	"selected_for" text,
	"entry" jsonb NOT NULL,
	CONSTRAINT "results_revision_no_roll_no_pk" PRIMARY KEY("revision_no","roll_no")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"revision_id" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"snapshot_key" text NOT NULL,
	"snapshot_sha256" text NOT NULL,
	"entry_count" integer NOT NULL,
	"loaded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "admit_status_queue_idx" ON "admit_status" USING btree ("status","urgent","queued_seq");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "results_selected_idx" ON "results" USING btree ("revision_no","selected_for","rank") WHERE selected_for is not null;