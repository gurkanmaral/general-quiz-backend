CREATE SCHEMA "kno_duels";
--> statement-breakpoint
CREATE SCHEMA "kno_push";
--> statement-breakpoint
CREATE TABLE "kno_duels"."duel" (
	"id" text PRIMARY KEY NOT NULL,
	"quiz_slug" text NOT NULL,
	"question_slugs" text[] NOT NULL,
	"challenger_id" text NOT NULL,
	"opponent_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kno_duels"."duel_answer" (
	"duel_id" text NOT NULL,
	"user_id" text NOT NULL,
	"position" smallint NOT NULL,
	"selected_index" smallint NOT NULL,
	"correct" boolean NOT NULL,
	"answered_at" timestamp with time zone NOT NULL,
	CONSTRAINT "duel_answer_duel_id_user_id_position_pk" PRIMARY KEY("duel_id","user_id","position")
);
--> statement-breakpoint
CREATE TABLE "kno_push"."subscription" (
	"endpoint" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"time_zone" text NOT NULL,
	"hour" smallint NOT NULL,
	"language" text NOT NULL,
	"handled_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kno_progress"."review_item" (
	"user_id" text NOT NULL,
	"question_slug" text NOT NULL,
	"step" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	CONSTRAINT "review_item_user_id_question_slug_pk" PRIMARY KEY("user_id","question_slug")
);
--> statement-breakpoint
ALTER TABLE "kno_duels"."duel" ADD CONSTRAINT "duel_challenger_id_user_id_fk" FOREIGN KEY ("challenger_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_duels"."duel" ADD CONSTRAINT "duel_opponent_id_user_id_fk" FOREIGN KEY ("opponent_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_duels"."duel_answer" ADD CONSTRAINT "duel_answer_duel_id_duel_id_fk" FOREIGN KEY ("duel_id") REFERENCES "kno_duels"."duel"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_duels"."duel_answer" ADD CONSTRAINT "duel_answer_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_push"."subscription" ADD CONSTRAINT "subscription_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_progress"."review_item" ADD CONSTRAINT "review_item_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "duel_challenger_idx" ON "kno_duels"."duel" USING btree ("challenger_id");--> statement-breakpoint
CREATE INDEX "duel_opponent_idx" ON "kno_duels"."duel" USING btree ("opponent_id");--> statement-breakpoint
CREATE INDEX "push_subscription_user_idx" ON "kno_push"."subscription" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "review_item_due_idx" ON "kno_progress"."review_item" USING btree ("user_id","due_at");