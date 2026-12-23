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
CREATE INDEX `idx_bots_artifact_states_user_id` ON `bots_artifact_states` (`user_id`);
