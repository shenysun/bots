ALTER TABLE `bots_chat_runs` RENAME COLUMN `thread_id` TO `session_id`;--> statement-breakpoint
ALTER TABLE `bots_chat_runs` DROP INDEX `uq_bots_chat_runs_thread_client_msg`;--> statement-breakpoint
DROP INDEX `idx_bots_chat_runs_thread_status` ON `bots_chat_runs`;--> statement-breakpoint
ALTER TABLE `bots_bots` ADD `sdk_session_id` varchar(128);--> statement-breakpoint
ALTER TABLE `bots_chat_runs` ADD CONSTRAINT `uq_bots_chat_runs_session_client_msg` UNIQUE(`session_id`,`client_message_id`);--> statement-breakpoint
CREATE INDEX `idx_bots_chat_runs_session_status` ON `bots_chat_runs` (`session_id`,`status`);--> statement-breakpoint
UPDATE `bots_bots` b
SET b.`sdk_session_id` = (
  SELECT t.`sdk_session_id`
  FROM `bots_threads` t
  WHERE t.`bot_id` = b.`id`
    AND t.`deleted_at` IS NULL
    AND t.`sdk_session_id` IS NOT NULL
  ORDER BY t.`updated_at` DESC, t.`created_at` DESC
  LIMIT 1
)
WHERE b.`sdk_session_id` IS NULL;