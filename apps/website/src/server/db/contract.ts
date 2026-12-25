import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";

export const EXPECTED_MIGRATION_COUNT = 35;
export const EXPECTED_MIGRATION_CREATED_AT = 1798194273693;
export const KNOWN_MIGRATION_CREATED_AT = [
  1_784_838_061_460, 1_784_844_109_833, 1_784_844_695_392, 1_784_857_552_207, 1_784_858_550_283,
  1_784_860_224_866, 1_784_860_882_450, 1_784_861_885_633, 1_784_916_448_420, 1_784_919_690_458,
  1_785_004_560_682, 1_785_016_656_904, 1_785_024_389_331, 1_785_027_353_868, 1_785_085_877_317,
  1_785_282_742_299, 1_785_399_448_816, 1_785_400_611_767, 1_786_473_121_959, 1_787_254_532_866,
  1_791_282_334_819, 1_791_283_183_762, 1_791_418_205_037, 1791450160427, 1791571932408,
  1791573278955, 1791602325119, 1791610113104, 1791939720000, 1792321200000, 1795055014388,
  1796507672171, 1797050703544, 1797053290181, 1798194273693,
] as const;

// Keys are zero-based Drizzle journal indices. Each group becomes required
// as soon as that migration has run. Rebuilt tables keep their original index.
const tablesAdded: Record<number, string[]> = {
  0: ["account", "device", "event", "service", "session", "user", "verification"],
  4: ["api_token", "interaction"],
  5: ["device_authorization_request"],
  6: [
    "live_activity",
    "live_activity_delivery",
    "live_activity_delivery_attempt",
    "live_activity_operation",
  ],
  9: ["analytics_daily", "analytics_event", "analytics_user_day"],
  13: ["agent_notification"],
  14: ["apple_native_grant"],
  16: ["inbox_item", "inbox_item_event"],
  18: ["web_push_subscription"],
  19: ["macos_device"],
  20: ["app", "app_signing_key"],
  21: ["board_ask", "board_ask_event", "board_note", "board_work_item"],
  22: ["app_pass_use"],
  23: ["project"],
  24: [
    "app_member_state",
    "oncall_group",
    "oncall_override",
    "oncall_page",
    "oncall_page_recipient",
    "team",
    "team_invite",
    "team_member",
  ],
  25: ["oauth_access_token", "oauth_client", "oauth_consent", "oauth_refresh_token"],
  26: ["agent_notification_retry"],
  30: ["message_draft"],
  31: ["feedback"],
  34: ["live_activity_start_registration"],
};

const tableIntroducedAt = new Map(
  Object.entries(tablesAdded).flatMap(([index, names]) =>
    names.map((name) => [name, Number(index)] as const),
  ),
);
export const REQUIRED_TABLES = [...tableIntroducedAt.keys()];

// Use zero-based journal indices for required columns too.
const columnsIntroducedAt = [
  { table: "device", column: "unregister_secret_hash", index: 32 },
  { table: "live_activity_delivery", column: "end_replay_claim", index: 33 },
  { table: "live_activity_operation", column: "legacy_start_accepts", index: 34 },
] as const;

// The deployed migrations are immutable. Use Drizzle's own hashing of the
// complete SQL file once per process, never per health probe.
let migrationHashes: string[] | undefined;
function journalHashes() {
  migrationHashes ??= readMigrationFiles({ migrationsFolder: "drizzle" }).map(
    (migration) => migration.hash,
  );
  return migrationHashes;
}

function contractIssue(database: Database.Database, allowOlder: boolean): string | null {
  // Check insertion order, never sort by the timestamps we are validating.
  const history = database
    .prepare('select created_at, hash from "__drizzle_migrations" order by rowid limit ?')
    .all(EXPECTED_MIGRATION_COUNT + 1) as { created_at: number; hash: string }[];
  if (
    history.length === 0 ||
    (!allowOlder && history.length !== EXPECTED_MIGRATION_COUNT) ||
    history.some((row, index) => row.created_at !== KNOWN_MIGRATION_CREATED_AT[index])
  ) {
    return "Database has an unexpected migration version.";
  }

  const hashes = journalHashes();
  if (history.some((row, index) => row.hash !== hashes[index])) {
    return "Database has an unexpected migration hash.";
  }

  const placeholders = REQUIRED_TABLES.map(() => "?").join(",");
  const tables = new Set(
    database
      .prepare(
        `select lower(name) from sqlite_master where type = 'table' and lower(name) in (${placeholders})`,
      )
      .pluck()
      .all(...REQUIRED_TABLES),
  );
  for (const [name, index] of tableIntroducedAt) {
    if (index < history.length) {
      if (!tables.has(name)) return "Database is missing required tables.";
    } else if (tables.has(name)) {
      return "Database schema is ahead of its migration history.";
    }
  }
  const hasColumn = database.prepare(
    "select 1 from pragma_table_info(?) where name = ? collate nocase",
  );
  for (const { table, column, index } of columnsIntroducedAt) {
    const present = hasColumn.get(table, column);
    if (index < history.length) {
      if (!present) return "Database is missing required columns.";
    } else if (present) {
      return "Database schema is ahead of its migration history.";
    }
  }
  if (
    history.length > 34 &&
    !database
      .prepare(
        "select 1 from sqlite_master where type = 'trigger' and name = 'retain_live_activity_start_registration' and tbl_name = 'live_activity_delivery'",
      )
      .get()
  ) {
    return "Database is missing the START registration retention trigger.";
  }
  return null;
}

/** Readiness requires the current schema. */
export function databaseContractIssue(database: Database.Database): string | null {
  return contractIssue(database, false);
}

/** The incoming image takes the checkpoint before applying its migrations. */
export function databaseBackupContractIssue(database: Database.Database): string | null {
  return contractIssue(database, true);
}
