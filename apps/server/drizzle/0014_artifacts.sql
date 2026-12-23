CREATE TABLE `bots_artifact_revisions` (
	`id` varchar(36) NOT NULL,
	`artifact_id` varchar(36) NOT NULL,
	`version` int NOT NULL,
	`content` longtext NOT NULL,
	`summary` text,
	`author_bot_id` varchar(36) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_artifact_revisions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_artifact_revisions_artifact_version` UNIQUE(`artifact_id`,`version`)
);
--> statement-breakpoint
CREATE TABLE `bots_artifacts` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`title` varchar(200) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`current_version` int NOT NULL DEFAULT 1,
	`pinned` boolean NOT NULL DEFAULT false,
	`summary` text,
	`source_session_id` varchar(36),
	`creator_bot_id` varchar(36) NOT NULL,
	`last_author_bot_id` varchar(36) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	`updated_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_artifacts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_artifact_revisions_artifact_id` ON `bots_artifact_revisions` (`artifact_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_artifacts_user_updated` ON `bots_artifacts` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_bots_artifacts_user_pinned` ON `bots_artifacts` (`user_id`,`pinned`,`updated_at`);