ALTER TABLE `node_shares` ADD `expires_at` datetime(3);--> statement-breakpoint
ALTER TABLE `nyanpass_instances` ADD `service_state` varchar(8);--> statement-breakpoint
ALTER TABLE `nyanpass_instances` ADD `service_changed_at` datetime(3);