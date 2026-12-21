CREATE TABLE "kno_daily"."daily_set" (
	"daily_date" date NOT NULL,
	"position" smallint NOT NULL,
	"question_slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "daily_set_daily_date_position_pk" PRIMARY KEY("daily_date","position")
);
--> statement-breakpoint
ALTER TABLE "kno_daily"."answer" ADD COLUMN "position" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "kno_daily"."answer" DROP CONSTRAINT "answer_user_id_daily_date_pk";--> statement-breakpoint
ALTER TABLE "kno_daily"."answer" ADD CONSTRAINT "answer_user_id_daily_date_position_pk" PRIMARY KEY("user_id","daily_date","position");
