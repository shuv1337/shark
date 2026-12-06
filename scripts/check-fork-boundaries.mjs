import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

/** Generated top-level directories skipped ONLY by repo-relative path so `apps/expo/modules/*\/ios` is still scanned. */
const SKIP_RELATIVE_DIRS = new Set([
  "apps/expo/ios",
  "apps/expo/android",
  "apps/expo/.expo",
  "apps/expo/dist",
  "apps/expo/build",
]);

/** Dependency/cache directory names skipped anywhere under `apps/expo`. */
const SKIP_ANYWHERE_DIRS = new Set(["node_modules", ".expo"]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".icns",
  ".caf",
  ".wav",
  ".mp3",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".pdf",
]);

const FORBIDDEN_DOMAIN_PATTERNS = [
  { label: "ryan.ceo", pattern: /(^|[^a-z0-9-])([a-z0-9-]+\.)*ryan\.ceo\b/i },
  { label: "hark.fyi", pattern: /(^|[^a-z0-9-])([a-z0-9-]+\.)*hark\.fyi\b/i },
];

const FORBIDDEN_EXPO_PATTERNS = [
  { label: "ceo.ryan", pattern: /ceo\.ryan/i },
  ...FORBIDDEN_DOMAIN_PATTERNS,
  { label: "9G68SMNHEU", pattern: /9G68SMNHEU/i },
  {
    label: "upstream EAS project ID (0fce08a7-f312-4b58-a907-85a648113946)",
    pattern: /0fce08a7-f312-4b58-a907-85a648113946/i,
  },
  { label: "harkctl", pattern: /\bharkctl\b/i },
];

function toPosix(path) {
  return path.split(sep).join("/");
}

function collectFiles(root, directory) {
  const results = [];
  if (!existsSync(directory)) return results;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      const rel = toPosix(relative(root, fullPath));
      if (SKIP_ANYWHERE_DIRS.has(entry.name) || SKIP_RELATIVE_DIRS.has(rel)) continue;
      results.push(...collectFiles(root, fullPath));
      continue;
    }
    if (BINARY_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
    results.push(fullPath);
  }
  return results;
}

export function checkForkBoundaries(root = DEFAULT_ROOT) {
  const violations = [];
  const patchesDir = resolve(root, "patches");
  const patchName = existsSync(patchesDir)
    ? readdirSync(patchesDir).find(
        (name) => name.startsWith("expo-widgets@") && name.endsWith(".patch"),
      )
    : undefined;

  if (!patchName) {
    violations.push("expo-widgets patch is missing.");
  } else {
    const nativePatch = readFileSync(resolve(patchesDir, patchName), "utf8");
    for (const { label, pattern } of FORBIDDEN_DOMAIN_PATTERNS) {
      if (pattern.test(nativePatch)) {
        violations.push(`patches/${patchName} references forbidden upstream domain: ${label}`);
      }
    }
    if (!nativePatch.includes("https://shark.shuv.dev/api/live-activity-interactions/")) {
      violations.push("SHark Live Activity response endpoint is missing from expo-widgets patch.");
    }
  }

  const expoRoot = resolve(root, "apps/expo");
  for (const file of collectFiles(root, expoRoot)) {
    const contents = readFileSync(file, "utf8");
    const rel = toPosix(relative(root, file));
    for (const { label, pattern } of FORBIDDEN_EXPO_PATTERNS) {
      if (pattern.test(contents)) {
        violations.push(`${rel} references forbidden upstream identifier: ${label}`);
      }
    }
  }

  return { violations };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { violations } = checkForkBoundaries();
  if (violations.length > 0) {
    throw new Error(`Fork boundary violation(s):\n  ${violations.join("\n  ")}`);
  }
  console.log("Fork-owned native endpoints and apps/expo boundaries are current.");
}
