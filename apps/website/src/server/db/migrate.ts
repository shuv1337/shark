import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { db, sqlite } from "./index";

/**
 * Runs generated Drizzle migrations. The migrations folder is resolved from the
 * process working directory, which is apps/website in dev and /app in Docker.
 */
export function runMigrations(): void {
  const migrationsFolder = resolve(process.cwd(), "drizzle");
  if (!existsSync(migrationsFolder)) {
    throw new Error(`Migrations folder not found at ${migrationsFolder}`);
  }
  // Drizzle wraps all SQLite migrations in a transaction. Foreign-key PRAGMAs
  // inside generated table-rebuild migrations are therefore ignored, so the
  // toggle must happen before Drizzle opens its transaction.
  sqlite.pragma("foreign_keys = OFF");
  try {
    migrate(db, { migrationsFolder });
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
  const violations = sqlite.pragma("foreign_key_check") as unknown[];
  if (violations.length > 0) {
    throw new Error(`Database migration left ${violations.length} foreign-key violation(s)`);
  }
}

export function clearDuplicateLiveActivityPins(): void {
  const { changes } = sqlite
    .prepare(`
    UPDATE live_activity_delivery
    SET native_activity_id = NULL, update_token_ciphertext = NULL,
        update_token_updated_at = NULL, end_replay_claim = NULL, updated_at = ?
    WHERE (device_id, native_activity_id) IN (
      SELECT device_id, native_activity_id FROM live_activity_delivery
      WHERE native_activity_id IS NOT NULL
      GROUP BY device_id, native_activity_id HAVING count(*) > 1
    )
  `)
    .run(Date.now());
  console.info("[live-activity] Cleared duplicate pins", { count: changes });
}
