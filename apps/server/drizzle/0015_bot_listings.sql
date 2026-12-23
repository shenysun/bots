CREATE TABLE `bots_bot_listings` (
	`id` varchar(36) NOT NULL,
	`author_user_id` varchar(36) NOT NULL,
	`author_display_name` varchar(100) NOT NULL,
	`source_bot_id` varchar(36),
	`name` varchar(100) NOT NULL,
	`description` varchar(500) NOT NULL DEFAULT '',
	`avatar` varchar(64) NOT NULL,
	`system_prompt` text NOT NULL,
	`execution_enabled` boolean NOT NULL DEFAULT true,
	`web_search_enabled` boolean NOT NULL DEFAULT true,
	`target_preference` varchar(32) NOT NULL DEFAULT 'auto',
	`bundled_skills_json` longtext NOT NULL,
	`connector_declarations_json` text NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_bot_listings_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_bot_listings_author_id` ON `bots_bot_listings` (`author_user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_bot_listings_created_at` ON `bots_bot_listings` (`created_at`);