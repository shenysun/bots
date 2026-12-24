CREATE TABLE `bots_artifact_shares` (
	`id` varchar(36) NOT NULL,
	`artifact_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`token_prefix` varchar(32) NOT NULL,
	`snapshot_version` int NOT NULL,
	`snapshot_content` longtext NOT NULL,
	`snapshot_state_json` longtext NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `bots_artifact_shares_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_bots_artifact_shares_artifact_id` UNIQUE(`artifact_id`),
	CONSTRAINT `uq_bots_artifact_shares_token_hash` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `bots_artifact_states` (
	`artifact_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`state_json` longtext NOT NULL DEFAULT ('{}'),
	`version` int NOT NULL DEFAULT 0,
	`updated_by` varchar(36),
	`updated_at` timestamp(3),
	CONSTRAINT `bots_artifact_states_artifact_id` PRIMARY KEY(`artifact_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bots_artifact_shares_user_id` ON `bots_artifact_shares` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_artifact_states_user_id` ON `bots_artifact_states` (`user_id`);