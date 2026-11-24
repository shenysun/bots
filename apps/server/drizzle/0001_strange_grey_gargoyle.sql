CREATE TABLE `bots_transcript_entries` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_key` varchar(512) NOT NULL,
	`session_id` varchar(128) NOT NULL,
	`subpath` varchar(255) NOT NULL DEFAULT '',
	`entry_type` varchar(64) NOT NULL,
	`entry_key` varchar(128),
	`entry_json` longtext NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_transcript_entries_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_transcript_entries_identity` UNIQUE(`session_id`,`subpath`,`entry_key`)
);
--> statement-breakpoint
ALTER TABLE `bots_threads` ADD `sdk_session_id` varchar(128);--> statement-breakpoint
CREATE INDEX `idx_bots_transcript_entries_session` ON `bots_transcript_entries` (`session_id`,`subpath`,`id`);