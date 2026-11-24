ALTER TABLE `bots_bots` ADD `memory_notes` text;--> statement-breakpoint
UPDATE `bots_bots` SET `memory_notes` = '' WHERE `memory_notes` IS NULL;--> statement-breakpoint
ALTER TABLE `bots_bots` MODIFY COLUMN `memory_notes` text NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_bots` ADD `execution_enabled` boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_bots` ADD `web_search_enabled` boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_bots` ADD `target_preference` varchar(32) DEFAULT 'auto' NOT NULL;