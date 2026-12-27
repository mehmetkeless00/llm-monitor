ALTER TABLE "span_payloads" ADD COLUMN "input_bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "span_payloads" ADD COLUMN "output_bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "span_payloads" SET
  "input_bytes" = coalesce(octet_length("input"::text), 0),
  "output_bytes" = coalesce(octet_length("output"::text), 0);
