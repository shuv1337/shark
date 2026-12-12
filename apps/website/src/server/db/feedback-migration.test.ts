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

  it.each([2, 33])("rejects an altered hash at ledger row %i with an intact schema", (row) => {
    const database = open();
    runDrizzle(database, migrationRoot);
    expect(databaseContractIssue(database)).toBeNull();
    expect(databaseBackupContractIssue(database)).toBeNull();
    database
      .prepare("update __drizzle_migrations set hash = ? where rowid = ?")
      .run("a".repeat(64), row);
    expect(databaseContractIssue(database)).toMatch(/hash/);
    expect(databaseBackupContractIssue(database)).toMatch(/hash/);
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

it("0032 preserves registered devices and requires a new registration before anonymous removal", () => {
  const database = open();
  runDrizzle(database, migrationsUpTo(FEEDBACK_INDEX + 1));
  database.exec(`
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
      VALUES ('owner', 'Owner', 'owner@example.test', 1, 1, 1);
    INSERT INTO device (id, user_id, expo_push_token, created_at, last_seen_at)
      VALUES ('dev', 'owner', 'synthetic-push-token', 1, 1);
  `);
  runDrizzle(database, migrationRoot);
  expect(databaseContractIssue(database)).toBeNull();
  expect(
    database.prepare("SELECT id, user_id, active, unregister_secret_hash FROM device").get(),
  ).toEqual({
    id: "dev",
    user_id: "owner",
    active: 1,
    unregister_secret_hash: null,
  });
});
