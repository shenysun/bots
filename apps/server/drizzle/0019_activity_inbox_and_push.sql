CREATE TABLE `bots_push_subscriptions` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`endpoint` varchar(2048) NOT NULL,
	`endpoint_hash` varchar(64) NOT NULL,
	`p256dh` varchar(512) NOT NULL,
	`auth` varchar(512) NOT NULL,
	`device_label` varchar(120),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`last_seen_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_push_subscriptions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_push_subscriptions_endpoint_hash` UNIQUE(`endpoint_hash`)
);
--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `counted_toward_quota` boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `status` varchar(32);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `chat_run_id` varchar(36);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `target_type` varchar(16);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `target_id` varchar(36);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `summary` varchar(500);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `error_message` varchar(500);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `finished_at` timestamp(3);--> statement-breakpoint
ALTER TABLE `bots_routine_runs` ADD `duration_ms` int;--> statement-breakpoint
CREATE INDEX `idx_bots_push_subscriptions_user_id` ON `bots_push_subscriptions` (`user_id`);