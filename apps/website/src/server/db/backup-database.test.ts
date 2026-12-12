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

function checkpoint() {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/backup-database.ts"], {
    encoding: "utf8",
    env: { DATABASE_URL: source, BACKUP_DATABASE_URL: destination },
  });
}

afterAll(() => rmSync(directory, { recursive: true, force: true }));

it("publishes only verified checkpoints and never logs an exception or its path", () => {
  const missing = checkpoint();
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim()).toBe("[backup] Checkpoint failed Error");
  expect(existsSync(source)).toBe(false);

  const db = new Database(source);
  try {
    migrate(drizzle(db), { migrationsFolder: "drizzle" });
    const valid = checkpoint();
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout)).toEqual({ ok: true, file: "copy.sqlite" });
    expect(existsSync(destination)).toBe(true);
    db.exec("drop table feedback");
    const invalid = checkpoint();
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trim()).toBe(
      "[backup] Checkpoint refused Database is missing required tables.",
    );
    expect(existsSync(destination)).toBe(false);
  } finally {
    db.close();
  }
});
