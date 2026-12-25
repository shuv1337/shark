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
--> statement-breakpoint
-- Before 0034, unregister could erase an already counted registration.
-- Freeze only the excess over surviving accepts, bounded by missing targets.
-- A local follow-up without APNs status is not evidence of registration.
ALTER TABLE live_activity_operation ADD legacy_start_accepts integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
WITH evidence(activity_id, delivery_id, accepted, priority, attempt) AS (
  SELECT activity_id, id,
    status = 'active' OR native_activity_id IS NOT NULL OR update_token_updated_at IS NOT NULL,
    0, 0
  FROM live_activity_delivery
  UNION ALL
  SELECT activity_id, delivery_id, 1, 1, rowid FROM live_activity_delivery_attempt
  WHERE event IN ('update', 'end') AND apns_status IS NOT NULL
  UNION ALL
  SELECT activity_id, delivery_id, apns_status IS 200, 2, rowid FROM live_activity_delivery_attempt
  WHERE event = 'start'
), ranked AS (
  -- Match interruptedStartOutcome: the latest START overrides any registration.
  SELECT activity_id, accepted, row_number() OVER (
    PARTITION BY activity_id, delivery_id ORDER BY priority DESC, attempt DESC
  ) AS position FROM evidence
), surviving AS (
  SELECT activity_id, count(*) AS targets, sum(accepted) AS accepts
  FROM ranked WHERE position = 1 GROUP BY activity_id
)
UPDATE live_activity_operation AS op
SET legacy_start_accepts = min(op.accepted_count - surviving.accepts,
  op.accepted_count + op.failed_count - surviving.targets)
FROM surviving
WHERE op.activity_id = surviving.activity_id AND op.event = 'start'
  AND op.accepted_count > surviving.accepts
  AND op.accepted_count + op.failed_count > surviving.targets;
