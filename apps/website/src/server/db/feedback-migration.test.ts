import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  databaseBackupContractIssue,
  databaseContractIssue,
  EXPECTED_MIGRATION_COUNT,
} from "./contract";

const migrationRoot = resolve(process.cwd(), "drizzle");
const journal = JSON.parse(readFileSync(resolve(migrationRoot, "meta/_journal.json"), "utf8")) as {
  entries: Array<{ tag: string }>;
};

/** Journal entries up to and including 0030, wherever later migrations land. */
const AT_0030 = journal.entries.findIndex((entry) => entry.tag === "0030_message_drafts") + 1;
const FEEDBACK_INDEX = journal.entries.findIndex((entry) => entry.tag === "0031_agent_feedback");

const DEVICE_INDEX = journal.entries.findIndex((entry) => entry.tag === "0032_device_unregister");
const RECOVERY_INDEX = journal.entries.findIndex(
  (entry) => entry.tag === "0033_live_activity_recovery",
);

const databases: Database.Database[] = [];
const folders: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The real migrations folder, cut to the first `count` journal entries. */
function migrationsUpTo(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), "shark-migrations-"));
  folders.push(folder);
  cpSync(migrationRoot, folder, { recursive: true });
  writeFileSync(
    join(folder, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }),
  );
  return folder;
}

function open(): Database.Database {
  const database = new Database(":memory:");
  databases.push(database);
  return database;
}

/** Same steps as runMigrations: foreign keys off around Drizzle's transaction, then a check. */
function runDrizzle(database: Database.Database, migrationsFolder: string) {
  database.pragma("foreign_keys = OFF");
  migrate(drizzle(database), { migrationsFolder });
  database.pragma("foreign_keys = ON");
  expect(database.pragma("foreign_key_check")).toEqual([]);
}

const tables = (database: Database.Database) =>
  (
    database.prepare("select name from sqlite_master where type = 'table'").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);

describe("0031_agent_feedback migration", () => {
  it("follows 0030 directly in the journal", () => {
    expect(AT_0030).toBeGreaterThan(0);
    expect(FEEDBACK_INDEX).toBe(AT_0030);
  });

  it("leaves the full current history matching the readiness contract", () => {
    expect(journal.entries).toHaveLength(EXPECTED_MIGRATION_COUNT);
    const database = open();
    runDrizzle(database, migrationRoot);
    expect(databaseContractIssue(database)).toBeNull();
  });

  it("rejects a real schema 32 checkpoint claiming only 31 migrations", () => {
    const database = open();
    const schema32 = migrationsUpTo(FEEDBACK_INDEX + 1);
    runDrizzle(database, schema32);
    expect(databaseBackupContractIssue(database)).toBeNull();
    expect(tables(database)).toContain("feedback");
    database.exec("delete from __drizzle_migrations where rowid = 32");
    expect(databaseBackupContractIssue(database)).toMatch(/ahead/);
    expect(() => runDrizzle(database, schema32)).toThrow(/CREATE TABLE `feedback`/);
  });

  it.each([2, DEVICE_INDEX + 1, RECOVERY_INDEX + 1])(
    "rejects an altered hash at ledger row %i with an intact schema",
    (row) => {
      const database = open();
      runDrizzle(database, migrationRoot);
      expect(databaseContractIssue(database)).toBeNull();
      expect(databaseBackupContractIssue(database)).toBeNull();
      database
        .prepare("update __drizzle_migrations set hash = ? where rowid = ?")
        .run("a".repeat(64), row);
      expect(databaseContractIssue(database)).toMatch(/hash/);
      expect(databaseBackupContractIssue(database)).toMatch(/hash/);
    },
  );

  it("applies cleanly to a fresh database", () => {
    const database = open();
    runDrizzle(database, migrationRoot);
    expect(tables(database)).toContain("feedback");
  });

  it("upgrades a database at 0030 and keeps existing rows", () => {
    const database = open();
    runDrizzle(database, migrationsUpTo(AT_0030));
    expect(tables(database)).not.toContain("feedback");
    database.exec(`
      INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
        VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
      INSERT INTO api_token (id, user_id, name, token_hash, prefix, scopes, created_at)
        VALUES ('tok', 'owner', 'Agent', 'synthetic-agent-hash', 'synthetic', '[]', 1);
    `);

    runDrizzle(database, migrationsUpTo(FEEDBACK_INDEX + 1));
    expect(tables(database)).toContain("feedback");
    expect(database.prepare("select name from api_token where id = 'tok'").get()).toEqual({
      name: "Agent",
    });

    database
      .prepare(
        `insert into feedback (id, user_id, token_id, client, kind, message, context, created_at)
         values ('fb', 'owner', 'tok', 'Agent', 'bug', 'Broken', null, 2)`,
      )
      .run();
    expect(
      database
        .prepare("select name from sqlite_master where type = 'index' and tbl_name = 'feedback'")
        .all(),
    ).toContainEqual({ name: "feedback_user_created_at_idx" });
    // Deleting the account removes its reports; revoking the token does not.
    database.prepare("delete from api_token where id = 'tok'").run();
    expect(database.prepare("select count(*) as n from feedback").get()).toEqual({ n: 1 });
    database.prepare("delete from user where id = 'owner'").run();
    expect(database.prepare("select count(*) as n from feedback").get()).toEqual({ n: 0 });
  });
});

it("0032 preserves registered devices and requires a new registration before anonymous removal", () => {
  const database = open();
  runDrizzle(database, migrationsUpTo(FEEDBACK_INDEX + 1));
  database.exec(`
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
      VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
    INSERT INTO device (id, user_id, expo_push_token, created_at, last_seen_at)
      VALUES ('dev', 'owner', 'synthetic-push-token', 1, 1);
  `);
  expect(DEVICE_INDEX).toBe(FEEDBACK_INDEX + 1);
  runDrizzle(database, migrationsUpTo(DEVICE_INDEX + 1));
  expect(databaseBackupContractIssue(database)).toBeNull();
  expect(
    database.prepare("SELECT id, user_id, active, unregister_secret_hash FROM device").get(),
  ).toEqual({
    id: "dev",
    user_id: "owner",
    active: 1,
    unregister_secret_hash: null,
  });
});

describe("0033_live_activity_recovery migration", () => {
  it("upgrades a populated 0032 checkpoint and preserves attempt order and inbox events", () => {
    expect(RECOVERY_INDEX).toBe(DEVICE_INDEX + 1);
    const database = open();
    runDrizzle(database, migrationsUpTo(DEVICE_INDEX + 1));
    database.exec(`
      INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
        VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
      INSERT INTO api_token (id, user_id, name, token_hash, prefix, scopes, created_at)
        VALUES ('tok', 'owner', 'Agent', 'synthetic-agent-hash', 'synthetic', '[]', 1);
      INSERT INTO device (id, user_id, expo_push_token, unregister_secret_hash, created_at, last_seen_at)
        VALUES ('dev', 'owner', 'synthetic-device', 'synthetic-unregister-hash', 1, 1);
      INSERT INTO live_activity (id, user_id, requester_token_id, schema_version, props, status,
        sequence, expires_at, created_at, updated_at)
        VALUES ('act', 'owner', 'tok', 1, '{"title":"Test"}', 'ended', 1, 3, 1, 1);
      INSERT INTO live_activity_delivery (id, activity_id, device_id, status, environment,
        schema_version, created_at, updated_at)
        VALUES ('del', 'act', 'dev', 'ended', 'sandbox', 1, 1, 1);
      INSERT INTO live_activity_operation (id, activity_id, requester_token_id, event, sequence, created_at)
        VALUES ('op', 'act', 'tok', 'end', 1, 1);
      INSERT INTO live_activity_delivery_attempt (rowid, id, activity_id, delivery_id, operation_id,
        requester_token_id, event, sequence, apns_status, created_at)
        VALUES (42, 'first', 'act', 'del', 'op', 'tok', 'end', 1, NULL, 2),
               (60, 'second', 'act', 'del', 'op', 'tok', 'end', 1, 200, 2);
    `);
    const count = database.prepare("SELECT count(*) FROM __drizzle_migrations").pluck();
    expect(count.get()).toBe(33);
    expect(databaseBackupContractIssue(database)).toBeNull();
    expect(databaseContractIssue(database)).toMatch(/version/);

    runDrizzle(database, migrationsUpTo(RECOVERY_INDEX + 1));
    expect(count.get()).toBe(34);
    expect(databaseBackupContractIssue(database)).toBeNull();
    expect(databaseContractIssue(database)).toMatch(/version/);
    expect(
      database.prepare("SELECT unregister_secret_hash FROM device WHERE id = 'dev'").pluck().get(),
    ).toBe("synthetic-unregister-hash");
    expect(database.prepare("SELECT end_replay_claim FROM live_activity_delivery").get()).toEqual({
      end_replay_claim: null,
    });
    database.exec(`
      INSERT INTO live_activity_delivery_attempt (id, activity_id, delivery_id, operation_id,
        requester_token_id, event, sequence, apns_status, created_at)
        VALUES ('third', 'act', 'del', 'op', 'tok', 'end', 1, 200, 2);
      DELETE FROM device WHERE id = 'dev';
    `);
    expect(database.prepare("SELECT id FROM live_activity_delivery").all()).toEqual([]);
    expect(
      database.prepare("SELECT rowid, id FROM live_activity_delivery_attempt ORDER BY rowid").all(),
    ).toEqual([
      { rowid: 42, id: "first" },
      { rowid: 60, id: "second" },
      { rowid: 61, id: "third" },
    ]);
    expect(
      database
        .prepare("SELECT count(*) AS n FROM inbox_item_event WHERE kind = 'delivery_attempt'")
        .get(),
    ).toEqual({ n: 3 });
    expect(database.pragma("foreign_key_check")).toEqual([]);
    database.exec("DELETE FROM live_activity WHERE id = 'act'");
    expect(database.prepare("SELECT id FROM live_activity_delivery_attempt").all()).toEqual([]);
  });
});

it("0034 retains only otherwise lost registrations when a device leaves after upgrade", () => {
  const database = open();
  runDrizzle(database, migrationsUpTo(RECOVERY_INDEX + 1));
  database.exec(`
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
      VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
    INSERT INTO api_token (id, user_id, name, token_hash, prefix, scopes, created_at)
      VALUES ('tok', 'owner', 'Agent', 'synthetic-agent-hash', 'synthetic', '[]', 1);
    INSERT INTO device (id, user_id, expo_push_token, created_at, last_seen_at)
      VALUES ('dev', 'owner', 'synthetic-device', 1, 1);
    INSERT INTO live_activity (id, user_id, requester_token_id, schema_version, props, status,
      sequence, expires_at, created_at, updated_at)
      SELECT value, 'owner', 'tok', 1, '{}', 'ended', 1, 3, 1, 1
      FROM json_each('["registered","missing","receipt","followup"]');
    INSERT INTO live_activity_delivery (id, activity_id, device_id, status, environment,
      schema_version, created_at, updated_at, update_token_updated_at)
      SELECT 'del-' || id, id, 'dev', 'ended', 'sandbox', 1, 1, 1,
        CASE WHEN id != 'missing' THEN 2 END FROM live_activity;
    INSERT INTO live_activity_operation (id, activity_id, requester_token_id, event, sequence, created_at)
      VALUES ('start', 'receipt', 'tok', 'start', 0, 1), ('end', 'followup', 'tok', 'end', 1, 1);
    INSERT INTO live_activity_delivery_attempt (id, activity_id, delivery_id, operation_id,
      requester_token_id, event, sequence, apns_status, created_at)
      VALUES ('first', 'receipt', 'del-receipt', 'start', 'tok', 'start', 0, 410, 2),
             ('second', 'followup', 'del-followup', 'end', 'tok', 'end', 1, 200, 2);
  `);
  runDrizzle(database, migrationRoot);
  expect(databaseContractIssue(database)).toBeNull();
  const retained = database.prepare("SELECT * FROM live_activity_start_registration");
  expect(retained.all()).toEqual([]);
  database.exec("DELETE FROM device WHERE id = 'dev'");
  expect(retained.all()).toEqual([{ activity_id: "registered", delivery_id: "del-registered" }]);
  expect(
    database.prepare("SELECT count(*) FROM live_activity_delivery_attempt").pluck().get(),
  ).toBe(2);
  database.exec("DELETE FROM live_activity");
  expect(retained.all()).toEqual([]);
  expect(database.pragma("foreign_key_check")).toEqual([]);
});
