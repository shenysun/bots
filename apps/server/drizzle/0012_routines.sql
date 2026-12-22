CREATE TABLE `bots_routine_runs` (
	`id` varchar(36) NOT NULL,
	`routine_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`trigger_kind` varchar(16) NOT NULL,
	`triggered_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_routine_runs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `bots_routines` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(120) NOT NULL,
	`prompt` text NOT NULL,
	`target_type` varchar(16) NOT NULL,
	`target_id` varchar(36) NOT NULL,
	`mention_bot_ids_json` text,
	`trigger_kind` varchar(16) NOT NULL,
	`schedule_kind` varchar(16),
	`cron_expression` varchar(128),
	`run_at` timestamp(3),
	`timezone` varchar(100),
	`webhook_token_hash` varchar(64),
	`webhook_token_prefix` varchar(32),
	`enabled` boolean NOT NULL DEFAULT true,
	`next_run_at` timestamp(3),
	`last_run_at` timestamp(3),
	`last_run_status` varchar(32),
	`last_error` varchar(500),
	`consecutive_failures` int NOT NULL DEFAULT 0,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_routines_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_routine_runs_user_triggered` ON `bots_routine_runs` (`user_id`,`triggered_at`);--> statement-breakpoint
CREATE INDEX `idx_bots_routine_runs_routine_id` ON `bots_routine_runs` (`routine_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_routines_user_id` ON `bots_routines` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_routines_target` ON `bots_routines` (`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_routines_due` ON `bots_routines` (`enabled`,`trigger_kind`,`next_run_at`);