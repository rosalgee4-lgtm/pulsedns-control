ALTER TABLE `node_dns_records` ADD `resume_v4` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `node_dns_records` ADD `resume_v6` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `nodes` ADD `resume_v4` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `nodes` ADD `resume_v6` boolean DEFAULT false NOT NULL;