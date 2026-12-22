CREATE TABLE `queue_events` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`change` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `queue_events_session` ON `queue_events` (`session_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `queue_stream` (
	`id` integer PRIMARY KEY NOT NULL,
	`generation` text NOT NULL
);
