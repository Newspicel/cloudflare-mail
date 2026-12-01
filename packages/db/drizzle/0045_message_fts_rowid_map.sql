-- Key the message FTS index by an integer rowid. An equality on an UNINDEXED
-- FTS5 column is a full scan of the index, so deleting one message used to read
-- every message body. message.rowid can't be the key (a TEXT primary key leaves
-- it implicit, and VACUUM may renumber it), so message_fts_map records the FTS
-- rowid each message got. The index itself is kept as it is: the map is read off
-- its existing rows, so nothing is re-tokenized. Hand-written: drizzle-kit
-- doesn't model FTS5.
DROP TRIGGER IF EXISTS `message_fts_ai`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_fts_ad`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_fts_au`;--> statement-breakpoint
CREATE TABLE `message_fts_map` (
  `message_id` text PRIMARY KEY NOT NULL,
  `fts_rowid` integer NOT NULL
) WITHOUT ROWID;--> statement-breakpoint
INSERT OR REPLACE INTO `message_fts_map` (message_id, fts_rowid) SELECT message_id, rowid FROM `message_fts`;--> statement-breakpoint
CREATE TRIGGER `message_fts_ai` AFTER INSERT ON `message` BEGIN
  INSERT INTO `message_fts` (subject, snippet, body, from_text, to_text, message_id, mailbox_id)
  VALUES (new.subject, new.snippet, coalesce(new.body_text, ''), coalesce(new.from_name, '') || ' ' || new.from_addr, coalesce(new.to_text, ''), new.id, new.mailbox_id);
  INSERT OR REPLACE INTO `message_fts_map` (message_id, fts_rowid) VALUES (new.id, last_insert_rowid());
END;--> statement-breakpoint
CREATE TRIGGER `message_fts_ad` AFTER DELETE ON `message` BEGIN
  DELETE FROM `message_fts` WHERE rowid = (SELECT fts_rowid FROM `message_fts_map` WHERE message_id = old.id);
  DELETE FROM `message_fts_map` WHERE message_id = old.id;
END;--> statement-breakpoint
CREATE TRIGGER `message_fts_au` AFTER UPDATE OF subject, snippet, from_name, from_addr ON `message` BEGIN
  DELETE FROM `message_fts` WHERE rowid = (SELECT fts_rowid FROM `message_fts_map` WHERE message_id = old.id);
  INSERT INTO `message_fts` (subject, snippet, body, from_text, to_text, message_id, mailbox_id)
  VALUES (new.subject, new.snippet, coalesce(new.body_text, ''), coalesce(new.from_name, '') || ' ' || new.from_addr, coalesce(new.to_text, ''), new.id, new.mailbox_id);
  INSERT OR REPLACE INTO `message_fts_map` (message_id, fts_rowid) VALUES (new.id, last_insert_rowid());
END;--> statement-breakpoint
-- 0003 named the invite token index user_invite_token_uq; the schema (and every
-- snapshot since) calls it user_invite_token_unique.
DROP INDEX IF EXISTS `user_invite_token_uq`;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `user_invite_token_unique` ON `user_invite` (`token`);
