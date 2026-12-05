CREATE TABLE "admit_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"applicant_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"photo_key" text NOT NULL,
	"photo_version" integer NOT NULL,
	"urgent" boolean DEFAULT false NOT NULL,
	"pdf_key" text,
	"reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"enqueued_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"dry_run" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"cancelled_centre_id" text,
	"input_hash" text,
	"output_hash" text,
	"allocated" integer,
	"unallocated" integer,
	"moved" integer,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"district_prefs" jsonb NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"applied_at" text NOT NULL,
	"photo_key" text NOT NULL,
	"photo_version" integer NOT NULL,
	"fee_settled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "candidates_roll_no_unique" UNIQUE("roll_no")
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"seats" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"scribe_seats" integer NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"cancel_reason" text,
	CONSTRAINT "centres_code_unique" UNIQUE("code")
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
CREATE TABLE "seat_changes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"from_slot" text NOT NULL,
	"to_slot" text NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"roll_no" text NOT NULL,
	"run_id" uuid NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"preference_rank" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slots" (
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"capacity" integer NOT NULL,
	"allocated" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "slots_centre_id_shift_pk" PRIMARY KEY("centre_id","shift"),
	CONSTRAINT "slots_not_overfilled" CHECK ("slots"."allocated" >= 0 and "slots"."allocated" <= "slots"."capacity")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_version_uq" ON "admit_cards" USING btree ("applicant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_one_valid_uq" ON "admit_cards" USING btree ("applicant_id") WHERE status in ('PENDING', 'READY');--> statement-breakpoint
CREATE INDEX "admit_cards_pending_idx" ON "admit_cards" USING btree ("enqueued_at") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "seats_one_person_per_seat_uq" ON "seats" USING btree ("centre_id","shift","seat_no");