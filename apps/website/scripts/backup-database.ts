import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { databaseBackupContractIssue } from "../src/server/db/contract";
import { errorClass } from "../src/server/lib/error-class";

function backupDatabase() {
  const source = resolve(process.env.DATABASE_URL ?? "/data/hark.sqlite");
  const destination = resolve(
    process.env.BACKUP_DATABASE_URL ??
      `/data/backups/hark.sqlite.${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
  );
  if (source === destination) return "Backup destination must differ from DATABASE_URL.";

  mkdirSync(dirname(destination), { recursive: true });
  const live = new Database(source, { fileMustExist: true });
  try {
    live.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    live.close();
  }
  copyFileSync(source, destination);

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
    console.error("[backup] Checkpoint refused", issue);
    process.exitCode = 1;
  }
} catch (error) {
  console.error("[backup] Checkpoint failed", errorClass(error));
  process.exitCode = 1;
}
