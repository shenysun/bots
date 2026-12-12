CREATE TABLE `bots_bot_connectors` (
	`bot_id` varchar(36) NOT NULL,
	`connector_id` varchar(36) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `uq_bots_bot_connectors_bot_connector` UNIQUE(`bot_id`,`connector_id`)
);
--> statement-breakpoint
CREATE TABLE `bots_mcp_connectors` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(100) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`transport` varchar(16) NOT NULL,
	`url` varchar(2048) NOT NULL,
	`encrypted_headers` text NOT NULL,
	`header_keys_json` text NOT NULL,
	`approval_mode` varchar(32) NOT NULL DEFAULT 'write_only',
	`enabled` boolean NOT NULL DEFAULT true,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_mcp_connectors_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_bot_connectors_connector_id` ON `bots_bot_connectors` (`connector_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_mcp_connectors_user_id` ON `bots_mcp_connectors` (`user_id`);