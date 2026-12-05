CREATE TABLE "answer_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"items" jsonb NOT NULL,
	"note" text NOT NULL,
	"objection_deadline" timestamp with time zone,
	"published_by" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"roll_no" text NOT NULL,
	"dob" text NOT NULL,
	"department_prefs" jsonb NOT NULL,
	CONSTRAINT "candidates_roll_no_unique" UNIQUE("roll_no")
);
--> statement-breakpoint
CREATE TABLE "merit_entries" (
	"revision_id" uuid NOT NULL,
	"applicant_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"rank" integer NOT NULL,
	"entry" jsonb NOT NULL,
	CONSTRAINT "merit_entries_revision_id_applicant_id_pk" PRIMARY KEY("revision_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "normalisation_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer NOT NULL,
	"key_ids" jsonb NOT NULL,
	"params" jsonb NOT NULL,
	"formula" text NOT NULL,
	"inputs_hash" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "normalisation_versions_version_unique" UNIQUE("version")
);
--> statement-breakpoint
CREATE TABLE "normalised_marks" (
	"normalisation_id" uuid NOT NULL,
	"sheet_id" uuid NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"key_id" uuid NOT NULL,
	"raw_quarters" integer NOT NULL,
	"normalised" double precision NOT NULL,
	CONSTRAINT "normalised_marks_normalisation_id_sheet_id_pk" PRIMARY KEY("normalisation_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"key_id" uuid NOT NULL,
	"claim" text NOT NULL,
	"proposed" jsonb NOT NULL,
	"status" text NOT NULL,
	"refunded" boolean DEFAULT false NOT NULL,
	"filed_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text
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
CREATE TABLE "posts" (
	"department_code" text PRIMARY KEY NOT NULL,
	"posts" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "processed_messages" (
	"consumer" text NOT NULL,
	"message_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"revision_no" integer NOT NULL,
	"normalisation_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"posts_snapshot" jsonb NOT NULL,
	"provisional_key_ids" jsonb NOT NULL,
	"snapshot_key" text,
	"snapshot_sha256" text,
	"entry_count" integer,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "result_revisions_revision_no_unique" UNIQUE("revision_no")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"raw_quarters" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"multiple" integer NOT NULL,
	"dropped" integer NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_key_id_pk" PRIMARY KEY("sheet_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "scoring_chunks" (
	"run_id" uuid NOT NULL,
	"chunk_no" integer NOT NULL,
	"sheet_ids" jsonb NOT NULL,
	"status" text NOT NULL,
	"enqueued_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "scoring_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "scoring_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"total_sheets" integer NOT NULL,
	"total_chunks" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"answers" jsonb NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"read_method" text NOT NULL,
	"event_version" integer NOT NULL,
	"withdrawn" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"sheet_count" integer NOT NULL,
	"manifest_hash" text NOT NULL,
	"closed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "answer_keys_shift_version_uq" ON "answer_keys" USING btree ("shift","version");--> statement-breakpoint
CREATE INDEX "merit_rank_idx" ON "merit_entries" USING btree ("revision_id","rank");--> statement-breakpoint
CREATE UNIQUE INDEX "objections_one_per_question_uq" ON "objections" USING btree ("applicant_id","key_id","question");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "scores_key_idx" ON "scores" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "scoring_chunks_pending_idx" ON "scoring_chunks" USING btree ("status") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "scoring_sheets_shift_idx" ON "sheets" USING btree ("shift");