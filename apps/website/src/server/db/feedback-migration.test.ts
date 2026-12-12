import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { databaseContractIssue, EXPECTED_MIGRATION_COUNT } from "./contract";

const migrationRoot = resolve(process.cwd(), "drizzle");
const journal = JSON.parse(readFileSync(resolve(migrationRoot, "meta/_journal.json"), "utf8")) as {
  entries: Array<{ tag: string }>;
};

/** Journal entries up to and including 0030, wherever later migrations land. */
const AT_0030 = journal.entries.findIndex((entry) => entry.tag === "0030_message_drafts") + 1;
const FEEDBACK_INDEX = journal.entries.findIndex((entry) => entry.tag === "0031_agent_feedback");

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

describe("Live Activity recovery migration", () => {
  it("keeps attempt order and inbox events across the rebuild and device deletion", () => {
    const index = journal.entries.findIndex((entry) => entry.tag === "0032_live_activity_recovery");
    expect(index).toBeGreaterThan(FEEDBACK_INDEX);
    const database = open();
    runDrizzle(database, migrationsUpTo(index));
    database.exec(`
      INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
        VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
      INSERT INTO api_token (id, user_id, name, token_hash, prefix, scopes, created_at)
        VALUES ('tok', 'owner', 'Agent', 'synthetic-agent-hash', 'synthetic', '[]', 1);
      INSERT INTO device (id, user_id, expo_push_token, created_at, last_seen_at)
        VALUES ('dev', 'owner', 'synthetic-device', 1, 1);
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
    runDrizzle(database, migrationRoot);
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
