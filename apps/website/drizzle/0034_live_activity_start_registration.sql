CREATE TABLE `live_activity_start_registration` (
	`activity_id` text NOT NULL,
	`delivery_id` text NOT NULL,
	PRIMARY KEY(`activity_id`, `delivery_id`),
	FOREIGN KEY (`activity_id`) REFERENCES `live_activity`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
-- Mirror registeredStartTargets at the point where unregister removes the
-- delivery. START receipts and follow-ups that reached APNs already survive.
CREATE TRIGGER `retain_live_activity_start_registration`
AFTER DELETE ON `live_activity_delivery`
WHEN (OLD.status = 'active' OR OLD.native_activity_id IS NOT NULL OR OLD.update_token_updated_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM live_activity WHERE id = OLD.activity_id)
  AND NOT EXISTS (
    SELECT 1 FROM live_activity_delivery_attempt
    WHERE activity_id = OLD.activity_id AND delivery_id = OLD.id
      AND (event = 'start' OR apns_status IS NOT NULL)
  )
BEGIN
  INSERT INTO live_activity_start_registration (activity_id, delivery_id)
  VALUES (OLD.activity_id, OLD.id);
END;
