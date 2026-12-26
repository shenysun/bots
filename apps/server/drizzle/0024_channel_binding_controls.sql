ALTER TABLE `bots_channel_bindings` ADD `inbound_only` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `bots_channel_bindings` ADD `preferred_machine_id` varchar(64);--> statement-breakpoint
ALTER TABLE `bots_channel_pairing_codes` ADD `inbound_only` boolean DEFAULT false NOT NULL;