import type Database from "better-sqlite3";

export const EXPECTED_MIGRATION_COUNT = 32;
export const EXPECTED_MIGRATION_CREATED_AT = 1796507672171;
export const KNOWN_MIGRATION_CREATED_AT = [
  1_784_838_061_460, 1_784_844_109_833, 1_784_844_695_392, 1_784_857_552_207, 1_784_858_550_283,
  1_784_860_224_866, 1_784_860_882_450, 1_784_861_885_633, 1_784_916_448_420, 1_784_919_690_458,
  1_785_004_560_682, 1_785_016_656_904, 1_785_024_389_331, 1_785_027_353_868, 1_785_085_877_317,
  1_785_282_742_299, 1_785_399_448_816, 1_785_400_611_767, 1_786_473_121_959, 1_787_254_532_866,
  1_791_282_334_819, 1_791_283_183_762, 1_791_418_205_037, 1791450160427, 1791571932408,
  1791573278955, 1791602325119, 1791610113104, 1791939720000, 1792321200000, 1795055014388,
  1796507672171,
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
};

function requiredTables(count: number) {
  return Object.entries(tablesAdded).flatMap(([index, names]) =>
    Number(index) < count ? names : [],
  );
}

export const REQUIRED_TABLES = requiredTables(EXPECTED_MIGRATION_COUNT);

function contractIssue(database: Database.Database, allowOlder: boolean): string | null {
  // Check insertion order, never sort by the timestamps we are validating.
  const history = database
    .prepare('select created_at from "__drizzle_migrations" order by rowid limit ?')
    .pluck()
    .all(EXPECTED_MIGRATION_COUNT + 1);
  if (
    history.length === 0 ||
    (!allowOlder && history.length !== EXPECTED_MIGRATION_COUNT) ||
    history.some((when, index) => when !== KNOWN_MIGRATION_CREATED_AT[index])
  ) {
    return "Database has an unexpected migration version.";
  }

  const required = allowOlder ? requiredTables(history.length) : REQUIRED_TABLES;
  const placeholders = required.map(() => "?").join(",");
  const count = database
    .prepare(
      `select count(*) from sqlite_master where type = 'table' and name in (${placeholders})`,
    )
    .pluck()
    .get(...required);
  return count === required.length ? null : "Database is missing required tables.";
}

/** Readiness requires the current schema. */
export function databaseContractIssue(database: Database.Database): string | null {
  return contractIssue(database, false);
}

/** The incoming image takes the checkpoint before applying its migrations. */
export function databaseBackupContractIssue(database: Database.Database): string | null {
  return contractIssue(database, true);
}
