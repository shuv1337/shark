import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const patchName = readdirSync(resolve(root, "patches")).find(
  (name) => name.startsWith("expo-widgets@") && name.endsWith(".patch"),
);
if (!patchName) {
  throw new Error("Fork boundary violation: expo-widgets patch is missing.");
}
const nativePatch = readFileSync(resolve(root, "patches", patchName), "utf8");
const forbiddenOrigins = ["https://hark.ryan.ceo"];

for (const origin of forbiddenOrigins) {
  if (nativePatch.includes(origin)) {
    throw new Error(`Fork boundary violation: native patch references ${origin}`);
  }
}

if (!nativePatch.includes("https://shark.shuv.dev/api/live-activity-interactions/")) {
  throw new Error("Fork boundary violation: SHark Live Activity response endpoint is missing.");
}

const SKIP_DIRS = new Set(["node_modules", ".expo", "ios", "android", "dist", "build"]);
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

const FORBIDDEN_EXPO_PATTERNS = [
  { label: "ceo.ryan", pattern: /ceo\.ryan/i },
  { label: "hark.fyi", pattern: /hark\.fyi/i },
  { label: "hark.ryan.ceo", pattern: /hark\.ryan\.ceo/i },
  { label: "9G68SMNHEU", pattern: /9G68SMNHEU/ },
  {
    label: "upstream EAS project ID (0fce08a7-f312-4b58-a907-85a648113946)",
    pattern: /0fce08a7-f312-4b58-a907-85a648113946/i,
  },
  { label: "harkctl", pattern: /\bharkctl\b/i },
];

function collectFiles(directory) {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      results.push(...collectFiles(join(directory, entry.name)));
      continue;
    }
    if (BINARY_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
    results.push(join(directory, entry.name));
  }
  return results;
}

const expoRoot = resolve(root, "apps/expo");
const violations = [];
for (const file of collectFiles(expoRoot)) {
  const contents = readFileSync(file, "utf8");
  for (const { label, pattern } of FORBIDDEN_EXPO_PATTERNS) {
    if (pattern.test(contents)) {
      violations.push(`${relative(root, file)} references forbidden upstream identifier: ${label}`);
    }
  }
}

if (violations.length > 0) {
  throw new Error(`Fork boundary violation(s) under apps/expo:\n  ${violations.join("\n  ")}`);
}

console.log("Fork-owned native endpoints and apps/expo boundaries are current.");
