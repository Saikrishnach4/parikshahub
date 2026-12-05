CREATE TABLE "attendance" (
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"centre_code" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_roll_no_shift_pk" PRIMARY KEY("roll_no","shift")
);
--> statement-breakpoint
CREATE TABLE "batch_sheets" (
	"batch_id" text NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"received" boolean DEFAULT false NOT NULL,
	CONSTRAINT "batch_sheets_batch_id_serial_pk" PRIMARY KEY("batch_id","serial")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"hub_code" text NOT NULL,
	"manifest_hash" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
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
CREATE TABLE "rolls" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"first_batch_id" text NOT NULL,
	"read_state" text NOT NULL,
	"release" text DEFAULT 'NONE' NOT NULL,
	"roll_no" text,
	"shift" integer,
	"answers" jsonb,
	"ambiguous" jsonb,
	"read_method" text,
	"detail" text,
	"uploaded_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "sheets_serial_unique" UNIQUE("serial")
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"sheet_count" integer NOT NULL,
	"manifest_hash" text NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"closed_by" text NOT NULL,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" text NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"outcome" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_roll_shift_idx" ON "sheets" USING btree ("roll_no","shift");--> statement-breakpoint
CREATE INDEX "sheets_open_idx" ON "sheets" USING btree ("read_state") WHERE read_state <> 'READ';