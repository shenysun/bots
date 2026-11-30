CREATE TABLE `bots_group_members` (
	`group_id` varchar(36) NOT NULL,
	`bot_id` varchar(36) NOT NULL,
	`position` int NOT NULL DEFAULT 0,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `uq_bots_group_members_group_bot` UNIQUE(`group_id`,`bot_id`)
);
--> statement-breakpoint
CREATE TABLE `bots_groups` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(100) NOT NULL,
	`description` varchar(500) NOT NULL DEFAULT '',
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_groups_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
DROP TABLE `bots_threads`;--> statement-breakpoint
CREATE INDEX `idx_bots_group_members_bot_id` ON `bots_group_members` (`bot_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_groups_user_id` ON `bots_groups` (`user_id`);