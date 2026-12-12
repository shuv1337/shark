PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_live_activity_delivery_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`activity_id` text NOT NULL,
	`delivery_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`requester_token_id` text,
	`requester_service_id` text,
	`event` text NOT NULL,
	`sequence` integer NOT NULL,
	`apns_status` integer,
	`apns_reason` text,
	`apns_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`activity_id`) REFERENCES `live_activity`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`operation_id`) REFERENCES `live_activity_operation`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requester_token_id`) REFERENCES `api_token`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requester_service_id`) REFERENCES `service`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "live_activity_attempt_requester_check" CHECK(("requester_token_id" is not null) != ("requester_service_id" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_live_activity_delivery_attempt`(rowid, "id", "activity_id", "delivery_id", "operation_id", "requester_token_id", "requester_service_id", "event", "sequence", "apns_status", "apns_reason", "apns_id", "created_at") SELECT rowid, "id", "activity_id", "delivery_id", "operation_id", "requester_token_id", "requester_service_id", "event", "sequence", "apns_status", "apns_reason", "apns_id", "created_at" FROM `live_activity_delivery_attempt`;--> statement-breakpoint
DROP TABLE `live_activity_delivery_attempt`;--> statement-breakpoint
ALTER TABLE `__new_live_activity_delivery_attempt` RENAME TO `live_activity_delivery_attempt`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `live_activity_attempt_token_created_idx` ON `live_activity_delivery_attempt` (`requester_token_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `live_activity_attempt_activity_created_idx` ON `live_activity_delivery_attempt` (`activity_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `live_activity_delivery` ADD `end_replay_claim` text;--> statement-breakpoint
CREATE TRIGGER `inbox_live_activity_attempt_insert`
AFTER INSERT ON `live_activity_delivery_attempt`
BEGIN
  INSERT OR IGNORE INTO `inbox_item_event` (
    `id`, `inbox_item_id`, `dedupe_key`, `kind`, `detail`, `result`,
    `accepted_count`, `failed_count`, `occurred_at`
  )
  SELECT
    'iboxev:attempt:' || NEW.id,
    CASE WHEN a.interaction_id IS NULL
      THEN 'ibox:live_activity:' || a.id
      ELSE 'ibox:interaction:' || a.interaction_id END,
    'attempt:' || NEW.id, 'delivery_attempt', NEW.apns_reason,
    CASE WHEN NEW.apns_status BETWEEN 200 AND 299 THEN 'Accepted'
         ELSE coalesce(NEW.apns_reason, 'Failed') END,
    CASE WHEN NEW.apns_status BETWEEN 200 AND 299 THEN 1 ELSE 0 END,
    CASE WHEN NEW.apns_status BETWEEN 200 AND 299 THEN 0 ELSE 1 END,
    NEW.created_at
  FROM live_activity a WHERE a.id = NEW.activity_id;
END;
