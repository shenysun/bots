CREATE TABLE `bots_chat_runs` (
	`id` varchar(36) NOT NULL,
	`thread_id` varchar(36) NOT NULL,
	`bot_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`client_message_id` varchar(128),
	`status` varchar(16) NOT NULL,
	`owner_instance_id` varchar(64) NOT NULL,
	`heartbeat_at` timestamp(3) NOT NULL,
	`error_code` varchar(64),
	`error_message` varchar(500),
	`started_at` timestamp(3) NOT NULL,
	`completed_at` timestamp(3),
	CONSTRAINT `bots_chat_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_chat_runs_thread_client_msg` UNIQUE(`thread_id`,`client_message_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_chat_runs_thread_status` ON `bots_chat_runs` (`thread_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_bots_chat_runs_status_heartbeat` ON `bots_chat_runs` (`status`,`heartbeat_at`);--> statement-breakpoint
CREATE INDEX `idx_bots_chat_runs_user_id` ON `bots_chat_runs` (`user_id`);