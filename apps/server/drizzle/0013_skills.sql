CREATE TABLE `bots_bot_skills` (
	`bot_id` varchar(36) NOT NULL,
	`skill_id` varchar(36) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `uq_bots_bot_skills_bot_skill` UNIQUE(`bot_id`,`skill_id`)
);
--> statement-breakpoint
CREATE TABLE `bots_skills` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`name` varchar(100) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`description` varchar(500) NOT NULL DEFAULT '',
	`content` text NOT NULL,
	`deleted_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_skills_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_bot_skills_skill_id` ON `bots_bot_skills` (`skill_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_skills_user_id` ON `bots_skills` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_skills_user_slug` ON `bots_skills` (`user_id`,`slug`);