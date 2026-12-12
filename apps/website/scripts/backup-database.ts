import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { databaseBackupContractIssue } from "../src/server/db/contract";
import { errorClass } from "../src/server/lib/error-class";

let stage: "open" | "copy" | "verify" = "open";

function backupDatabase() {
  const source = resolve(process.env.DATABASE_URL ?? "/data/hark.sqlite");
  const destination = resolve(
    process.env.BACKUP_DATABASE_URL ??
      `/data/backups/hark.sqlite.${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
  );
  if (source === destination) return "Backup destination must differ from DATABASE_URL.";

  const live = new Database(source, { fileMustExist: true });
  try {
    live.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    live.close();
  }
  stage = "copy";
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  stage = "verify";

  let verified = false;
  try {
    const backup = new Database(destination, { readonly: true, fileMustExist: true });
    try {
      if (backup.pragma("integrity_check", { simple: true }) !== "ok")
        return "Backup failed integrity_check.";
      const issue = databaseBackupContractIssue(backup);
      if (issue) return issue;
      verified = true;
    } finally {
      backup.close();
    }
  } finally {
    if (!verified) rmSync(destination, { force: true });
    rmSync(`${destination}-wal`, { force: true });
    rmSync(`${destination}-shm`, { force: true });
  }
  console.log(JSON.stringify({ ok: true, file: basename(destination) }));
  return null;
}

try {
  const issue = backupDatabase();
  if (issue) {
    console.error("[backup]", stage, "refused", issue);
    process.exitCode = 1;
  }
} catch (error) {
  const code =
    error instanceof Database.SqliteError && /^SQLITE_[A-Z0-9_]+$/.test(error.code)
      ? error.code
      : errorClass(error);
  console.error("[backup]", stage, "failed", code);
  process.exitCode = 1;
}
