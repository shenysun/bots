CREATE TABLE `bots_digest_settings` (
	`user_id` varchar(36) NOT NULL,
	`enabled` boolean NOT NULL DEFAULT false,
	`delivery_time_local` varchar(5) NOT NULL DEFAULT '08:00',
	`timezone` varchar(100) NOT NULL DEFAULT 'UTC',
	`lookback_hours` int NOT NULL DEFAULT 24,
	`skip_if_empty` boolean NOT NULL DEFAULT true,
	`channel_binding_id` varchar(36),
	`next_delivery_at` timestamp(3),
	`last_delivered_at` timestamp(3),
	`last_error` varchar(500),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_digest_settings_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_digest_settings_due` ON `bots_digest_settings` (`enabled`,`next_delivery_at`);