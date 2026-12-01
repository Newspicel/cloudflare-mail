ALTER TABLE `mailbox` ADD `pending_purge_at` integer;--> statement-breakpoint
ALTER TABLE `message` ADD `reply_to_addrs` text;--> statement-breakpoint
ALTER TABLE `message` ADD `trashed_at` integer;--> statement-breakpoint
ALTER TABLE `message` ADD `rfc822_size` integer;--> statement-breakpoint
CREATE INDEX `message_trashed_at_idx` ON `message` (`trashed_at`) WHERE "message"."trashed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `block_request_message_idx` ON `block_request` (`message_id`);--> statement-breakpoint
CREATE INDEX `imap_folder_mailbox_idx` ON `imap_folder` (`mailbox_id`);--> statement-breakpoint
CREATE INDEX `message_label_label_idx` ON `message_label` (`label_id`);--> statement-breakpoint
CREATE INDEX `reminder_message_idx` ON `reminder` (`message_id`);--> statement-breakpoint
-- Backfills (hand-written): a purge already pending drains up to now; mail
-- already flag-trashed starts its retention window now.
UPDATE `mailbox` SET `pending_purge_at` = unixepoch() WHERE `pending_purge` IS NOT NULL;--> statement-breakpoint
UPDATE `message` SET `trashed_at` = unixepoch() WHERE (`flags` & 16) != 0;