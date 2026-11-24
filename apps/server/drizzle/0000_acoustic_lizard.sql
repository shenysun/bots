CREATE TABLE `bots_auth_sessions` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`expires_at` timestamp(3) NOT NULL,
	`revoked_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_auth_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_auth_sessions_token_hash` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `bots_bots` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(100) NOT NULL,
	`description` varchar(500) NOT NULL,
	`avatar` varchar(64) NOT NULL,
	`system_prompt` text NOT NULL,
	`is_default` boolean NOT NULL DEFAULT false,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_bots_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `bots_threads` (
	`id` varchar(36) NOT NULL,
	`bot_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`title` varchar(200) NOT NULL,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_threads_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `bots_users` (
	`id` varchar(36) NOT NULL,
	`email` varchar(255) NOT NULL,
	`password_hash` varchar(255) NOT NULL,
	`display_name` varchar(100) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_users_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_users_email` UNIQUE(`email`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_auth_sessions_user_id` ON `bots_auth_sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_bots_user_id` ON `bots_bots` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_bots_user_default` ON `bots_bots` (`user_id`,`is_default`);--> statement-breakpoint
CREATE INDEX `idx_bots_threads_bot_id` ON `bots_threads` (`bot_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_threads_user_id` ON `bots_threads` (`user_id`);