CREATE TABLE "childcare_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" date NOT NULL,
	"morning_carer" text NOT NULL,
	"afternoon_carer" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "childcare_days_date_unique" UNIQUE("date")
);
