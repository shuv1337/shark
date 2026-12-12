import Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  databaseBackupContractIssue,
  databaseContractIssue,
  EXPECTED_MIGRATION_COUNT,
  EXPECTED_MIGRATION_CREATED_AT,
  KNOWN_MIGRATION_CREATED_AT,
} from "./contract";

const databases: Database.Database[] = [];

function makeDatabase(createdAt: readonly number[]) {
  const database = new Database(":memory:");
  databases.push(database);
  database.exec(`
    create table "__drizzle_migrations" (
      id integer primary key autoincrement,
      hash text not null,
      created_at numeric
    );
  `);
  const insert = database.prepare(
    'insert into "__drizzle_migrations" (hash, created_at) values (?, ?)',
  );
  createdAt.forEach((timestamp, index) => {
    insert.run(`hash-${index}`, timestamp);
  });
  return database;
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

describe("databaseBackupContractIssue", () => {
  it("matches the actual table set after every migration, including pre-upgrade checkpoints", () => {
    const database = makeDatabase([]);
    database.pragma("foreign_keys = OFF");
    const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
    expect(migrations).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(migrations.at(-1)?.folderMillis).toBe(EXPECTED_MIGRATION_CREATED_AT);
    expect(migrations.map((migration) => migration.folderMillis)).toEqual(
      KNOWN_MIGRATION_CREATED_AT,
    );
    for (const [index, migration] of migrations.entries()) {
      for (const statement of migration.sql) database.exec(statement);
      if (index === 32 || index === 33) {
        // Either migration would try to add the same column a second time.
        expect(databaseBackupContractIssue(database)).toMatch(/ahead/);
      }
      database
        .prepare("insert into __drizzle_migrations (hash, created_at) values (?, ?)")
        .run(migration.hash, migration.folderMillis);
      expect(databaseBackupContractIssue(database)).toBeNull();
      if (index < migrations.length - 1) expect(databaseContractIssue(database)).toMatch(/version/);

      // Dropping any table at this checkpoint must invalidate the copy.
      const names = database
        .prepare(
          "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name != '__drizzle_migrations'",
        )
        .pluck()
        .all();
      for (const name of names) {
        database.exec(`savepoint missing; drop table "${name}"`);
        expect(databaseBackupContractIssue(database), String(name)).toBe(
          "Database is missing required tables.",
        );
        database.exec("rollback to missing; release missing");
      }
    }
    expect(databaseContractIssue(database)).toBeNull();
  });

  it("rejects reordered or duplicated intermediate timestamps even with the right count and maximum", () => {
    const [first, second, ...rest] = KNOWN_MIGRATION_CREATED_AT;
    for (const prefix of [
      [second, first],
      [first, first],
    ]) {
      const database = makeDatabase([...prefix, ...rest]);
      expect(databaseBackupContractIssue(database)).toMatch(/version/);
      expect(databaseContractIssue(database)).toMatch(/version/);
    }
  });

  it("rejects unknown, empty, and future migration states", () => {
    const knownPrefix = KNOWN_MIGRATION_CREATED_AT.slice(0, -1);
    expect(databaseBackupContractIssue(makeDatabase([...knownPrefix.slice(0, -1), 123]))).toBe(
      "Database has an unexpected migration version.",
    );
    expect(databaseBackupContractIssue(makeDatabase([]))).toBe(
      "Database has an unexpected migration version.",
    );
    expect(databaseBackupContractIssue(makeDatabase([...KNOWN_MIGRATION_CREATED_AT, 123]))).toBe(
      "Database has an unexpected migration version.",
    );
  });
});
