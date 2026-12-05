ALTER TABLE `tracks` ADD `duration_checked` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS `track_album`;--> statement-breakpoint
CREATE INDEX `playlist_track_id` ON `playlist_tracks` (`trackId`);--> statement-breakpoint
CREATE INDEX `track_library_order` ON `tracks` (`artist`,`album`,`title`);