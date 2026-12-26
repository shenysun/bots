CREATE TABLE `bots_bot_secrets` (
	`bot_id` varchar(36) NOT NULL,
	`secret_id` varchar(36) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `uq_bots_bot_secrets_bot_secret` UNIQUE(`bot_id`,`secret_id`)
);
--> statement-breakpoint
CREATE TABLE `bots_execution_secrets` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(64) NOT NULL,
	`description` varchar(200) NOT NULL DEFAULT '',
	`encrypted_value` text NOT NULL,
	`target_scope` varchar(32) NOT NULL DEFAULT 'both',
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_execution_secrets_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_execution_secrets_user_name` UNIQUE(`user_id`,`name`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_bot_secrets_secret_id` ON `bots_bot_secrets` (`secret_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_execution_secrets_user_id` ON `bots_execution_secrets` (`user_id`);