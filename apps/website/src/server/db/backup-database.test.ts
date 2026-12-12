import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, expect, it } from "vitest";

const directory = mkdtempSync(join(tmpdir(), "shark-backup-"));
const source = join(directory, "synthetic-private-name.sqlite");
const destination = join(directory, "copy.sqlite");

function checkpoint(copy = destination) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/backup-database.ts"], {
    encoding: "utf8",
    env: { DATABASE_URL: source, BACKUP_DATABASE_URL: copy },
  });
}

afterAll(() => rmSync(directory, { recursive: true, force: true }));

it("publishes only verified checkpoints and never logs an exception or its path", () => {
  const missing = checkpoint();
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim()).toBe("[backup] open failed SQLITE_CANTOPEN");
  expect(existsSync(source)).toBe(false);

  const db = new Database(source);
  try {
    const copyError = checkpoint(directory);
    expect(copyError.status).toBe(1);
    expect(copyError.stderr.trim()).toBe("[backup] copy failed Error");
    const noLedger = checkpoint();
    expect(noLedger.status).toBe(1);
    expect(noLedger.stderr.trim()).toBe("[backup] verify failed SQLITE_ERROR");
    expect(existsSync(destination)).toBe(false);
    migrate(drizzle(db), { migrationsFolder: "drizzle" });
    const valid = checkpoint();
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout)).toEqual({ ok: true, file: "copy.sqlite" });
    expect(existsSync(destination)).toBe(true);
    for (const [table, column] of [
      ["device", "unregister_secret_hash"],
      ["live_activity_delivery", "end_replay_claim"],
    ]) {
      db.exec(`alter table ${table} drop column ${column}`);
      const missingColumn = checkpoint();
      expect(missingColumn.status).toBe(1);
      expect(missingColumn.stderr.trim()).toBe(
        "[backup] verify refused Database is missing required columns.",
      );
      expect(existsSync(destination)).toBe(false);
      db.exec(`alter table ${table} add column ${column} text`);
    }
    db.exec("drop table feedback");
    const invalid = checkpoint();
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trim()).toBe(
      "[backup] verify refused Database is missing required tables.",
    );
    expect(existsSync(destination)).toBe(false);
  } finally {
    db.close();
  }
});
