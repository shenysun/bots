ALTER TABLE `bots_mcp_connectors` ADD `auth_type` varchar(16) DEFAULT 'headers' NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_mcp_connectors` ADD `oauth_status` varchar(24) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_mcp_connectors` ADD `oauth_expires_at` timestamp(3);--> statement-breakpoint
ALTER TABLE `bots_mcp_connectors` ADD `encrypted_oauth_state` text;