CREATE TABLE `bots_attachments` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`scope_type` varchar(16),
	`scope_id` varchar(36),
	`message_id` varchar(128),
	`filename` varchar(255) NOT NULL,
	`mime_type` varchar(255) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`size_bytes` bigint unsigned NOT NULL,
	`storage_driver` varchar(16) NOT NULL,
	`storage_key` varchar(512) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`bound_at` timestamp(3),
	CONSTRAINT `bots_attachments_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_attachments_user_id` ON `bots_attachments` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_attachments_scope` ON `bots_attachments` (`scope_type`,`scope_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_attachments_message_id` ON `bots_attachments` (`message_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_attachments_status_created` ON `bots_attachments` (`status`,`created_at`);