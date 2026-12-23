CREATE TABLE "kno_social"."group" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"link_token" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "group_link_token_unique" UNIQUE("link_token")
);
--> statement-breakpoint
CREATE TABLE "kno_social"."group_member" (
	"group_id" text NOT NULL,
	"user_id" text NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	CONSTRAINT "group_member_group_id_user_id_pk" PRIMARY KEY("group_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "kno_duels"."duel" ALTER COLUMN "opponent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "kno_duels"."duel" ADD COLUMN "link_token" text;--> statement-breakpoint
ALTER TABLE "kno_social"."group_member" ADD CONSTRAINT "group_member_group_id_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "kno_social"."group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kno_social"."group_member" ADD CONSTRAINT "group_member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "kno_accounts"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_member_user_idx" ON "kno_social"."group_member" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "kno_duels"."duel" ADD CONSTRAINT "duel_link_token_unique" UNIQUE("link_token");