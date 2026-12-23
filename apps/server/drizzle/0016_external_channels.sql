CREATE TABLE `bots_channel_bindings` (
	`id` varchar(36) NOT NULL,
	`channel_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`external_chat_id` varchar(128) NOT NULL,
	`external_chat_type` varchar(16) NOT NULL,
	`external_chat_title` varchar(255),
	`owner_external_user_id` varchar(128) NOT NULL,
	`target_type` varchar(16) NOT NULL,
	`target_id` varchar(36) NOT NULL,
	`notify_proactive` boolean NOT NULL DEFAULT false,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_channel_bindings_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_channel_bindings_channel_chat` UNIQUE(`channel_id`,`external_chat_id`)
);
--> statement-breakpoint
CREATE TABLE `bots_channel_pairing_codes` (
	`code_hash` varchar(64) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`channel_id` varchar(36) NOT NULL,
	`target_type` varchar(16) NOT NULL,
	`target_id` varchar(36) NOT NULL,
	`notify_proactive` boolean NOT NULL DEFAULT false,
	`expires_at` timestamp(3) NOT NULL,
	`consumed_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_channel_pairing_codes_code_hash` PRIMARY KEY(`code_hash`)
);
--> statement-breakpoint
CREATE TABLE `bots_channels` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`provider` varchar(32) NOT NULL,
	`name` varchar(100) NOT NULL,
	`encrypted_credentials` text NOT NULL,
	`credential_hint` varchar(64) NOT NULL,
	`enabled` boolean NOT NULL DEFAULT true,
	`status` varchar(24) NOT NULL DEFAULT 'disconnected',
	`last_error` varchar(500),
	`cursor` bigint unsigned,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_channels_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_channel_bindings_user_id` ON `bots_channel_bindings` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_channel_bindings_target` ON `bots_channel_bindings` (`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_channel_pairing_codes_user_expires` ON `bots_channel_pairing_codes` (`user_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_bots_channels_user_id` ON `bots_channels` (`user_id`);