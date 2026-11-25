CREATE TABLE `bots_desktop_hosts` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`machine_id` varchar(64) NOT NULL,
	`label` varchar(120) NOT NULL,
	`platform` varchar(16) NOT NULL,
	`arch` varchar(32) NOT NULL,
	`app_version` varchar(64) NOT NULL,
	`remote_use_enabled` boolean NOT NULL DEFAULT true,
	`last_seen_at` timestamp(3) NOT NULL DEFAULT (now()),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_desktop_hosts_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_desktop_hosts_user_machine` UNIQUE(`user_id`,`machine_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_desktop_hosts_user_id` ON `bots_desktop_hosts` (`user_id`);