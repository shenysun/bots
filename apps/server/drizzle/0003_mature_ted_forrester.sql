CREATE TABLE `bots_cloud_sandboxes` (
	`user_id` varchar(36) NOT NULL,
	`sandbox_id` varchar(128) NOT NULL,
	`workspace_root` varchar(255) NOT NULL DEFAULT '/home/user/workspace',
	`status` varchar(32) NOT NULL DEFAULT 'ready',
	`last_active_at` timestamp(3) NOT NULL DEFAULT (now()),
	`status_updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_cloud_sandboxes_user_id` PRIMARY KEY(`user_id`),
	CONSTRAINT `uq_bots_cloud_sandboxes_sandbox_id` UNIQUE(`sandbox_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_cloud_sandboxes_status` ON `bots_cloud_sandboxes` (`status`);