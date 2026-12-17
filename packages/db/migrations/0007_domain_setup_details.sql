ALTER TABLE "domains" ADD COLUMN "setup_details" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
UPDATE domains d SET setup_details = r.details
FROM domain_dns_records r
WHERE r.domain_id = d.id AND r.type = 'TXT' AND r.name = '_openagentinbox.' || d.name;
