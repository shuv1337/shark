import Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { databaseIsReady, EXPECTED_MIGRATION_COUNT, EXPECTED_MIGRATION_CREATED_AT } = await import(
  "./readiness"
);

// Pin the current readiness fixture independently of the validator.
const pinnedTables = [
  "account",
  "agent_notification",
  "agent_notification_retry",
  "analytics_daily",
  "analytics_event",
  "analytics_user_day",
  "api_token",
  "app",
  "app_member_state",
  "app_pass_use",
  "app_signing_key",
  "apple_native_grant",
  "board_ask",
  "board_ask_event",
  "board_note",
  "board_work_item",
  "device",
  "device_authorization_request",
  "event",
  "feedback",
  "inbox_item",
  "inbox_item_event",
  "interaction",
  "live_activity",
  "live_activity_delivery",
  "live_activity_delivery_attempt",
  "live_activity_operation",
  "live_activity_start_registration",
  "macos_device",
  "message_draft",
  "oauth_access_token",
  "oauth_client",
  "oauth_consent",
  "oauth_refresh_token",
  "oncall_group",
  "oncall_override",
  "oncall_page",
  "oncall_page_recipient",
  "project",
  "service",
  "session",
  "team",
  "team_invite",
  "team_member",
  "user",
  "verification",
  "web_push_subscription",
];
const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
const databases: Database.Database[] = [];

function makeDatabase(options?: { migrationCount?: number; latest?: number }) {
  const database = new Database(":memory:");
  databases.push(database);
  database.exec(`
    create table "__drizzle_migrations" (
      id integer primary key autoincrement,
      hash text not null,
      created_at numeric
    );
    ${pinnedTables.map((name) => `create table "${name}" (id text primary key);`).join("\n")}
  `);
  const count = options?.migrationCount ?? EXPECTED_MIGRATION_COUNT;
  if (count >= 33) database.exec("alter table device add column unregister_secret_hash text");
  if (count >= 34)
    database.exec("alter table live_activity_delivery add column end_replay_claim text");
  if (count >= 35)
    database.exec(`
    alter table live_activity_operation add column legacy_start_accepts integer default 0 not null;
    create trigger retain_live_activity_start_registration after delete on live_activity_delivery
    begin select 1; end;
  `);
  const insert = database.prepare(
    'insert into "__drizzle_migrations" (hash, created_at) values (?, ?)',
  );
  for (let index = 0; index < count; index += 1) {
    const migration = migrations[index];
    if (!migration) throw new Error("Missing test migration");
    const latest = options?.latest ?? migration.folderMillis;
    insert.run(migration.hash, index === count - 1 ? latest : migration.folderMillis);
  }
  return database;
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

describe("databaseIsReady", () => {
  it("accepts the exact expected schema", () => {
    expect(databaseIsReady(makeDatabase())).toBe(true);
  });

  it("rejects a current ledger without the 0032 device column", () => {
    const database = makeDatabase();
    database.exec("alter table device drop column unregister_secret_hash");
    expect(databaseIsReady(database)).toBe(false);
  });

  it("rejects a current ledger without the 0033 replay claim", () => {
    const database = makeDatabase();
    database.exec("alter table live_activity_delivery drop column end_replay_claim");
    expect(databaseIsReady(database)).toBe(false);
  });

  it("rejects a current ledger without the 0034 legacy count", () => {
    const database = makeDatabase();
    database.exec("alter table live_activity_operation drop column legacy_start_accepts");
    expect(databaseIsReady(database)).toBe(false);
  });

  it("rejects a current ledger without the 0034 retention trigger", () => {
    const database = makeDatabase();
    database.exec("drop trigger retain_live_activity_start_registration");
    expect(databaseIsReady(database)).toBe(false);
  });

  it("requires every pinned table despite a current ledger", () => {
    const database = makeDatabase();
    for (const name of pinnedTables) {
      database.exec(`savepoint missing; drop table "${name}"`);
      expect(databaseIsReady(database), name).toBe(false);
      database.exec("rollback to missing; release missing");
    }
  });

  it("rejects incomplete or unexpected migration state", () => {
    expect(databaseIsReady(makeDatabase({ migrationCount: EXPECTED_MIGRATION_COUNT - 1 }))).toBe(
      false,
    );
    expect(databaseIsReady(makeDatabase({ latest: EXPECTED_MIGRATION_CREATED_AT - 1 }))).toBe(
      false,
    );
  });
});
