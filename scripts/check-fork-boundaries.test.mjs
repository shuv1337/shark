import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkForkBoundaries } from "./check-fork-boundaries.mjs";

const VALID_PATCH = 'let url = "https://shark.shuv.dev/api/live-activity-interactions/"\n';

function withFixture(files, run) {
  const root = mkdtempSync(join(tmpdir(), "shark-fork-boundaries-"));
  const allFiles = {
    "patches/expo-widgets@1.0.0.patch": VALID_PATCH,
    "apps/expo/app.config.ts":
      'export default () => ({ name: "SHark", scheme: ["shark", "hark"] });\n',
    ...files,
  };
  for (const [file, contents] of Object.entries(allFiles)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  }
  try {
    run(checkForkBoundaries(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("clean fixture passes and allows sharkctl", () => {
  withFixture(
    {
      "apps/expo/src/example.ts": 'export const cli = "sharkctl";\n',
      "apps/expo/modules/shark-key-commands/ios/SharkKeyCommands.swift": "// clean native code\n",
      // Generated top-level apps/expo/ios and apps/expo/.expo are skipped.
      "apps/expo/ios/Generated.swift": "// ignored generated marker: ryan.ceo\n",
      "apps/expo/.expo/types/router.d.ts": "// ignored generated marker: hark.fyi\n",
    },
    ({ violations }) => {
      assert.deepEqual(violations, []);
    },
  );
});

test("scans apps/expo/modules/*/ios and catches markers there", () => {
  withFixture(
    {
      "apps/expo/modules/x/ios/Leaky.swift": 'let bundle = "ceo.ryan.hark"\n',
    },
    ({ violations }) => {
      assert.equal(violations.length, 1);
      assert.match(violations[0], /apps\/expo\/modules\/x\/ios\/Leaky\.swift.*ceo\.ryan/);
    },
  );
});

test("scans nested .expo directories under apps/expo and catches markers there", () => {
  withFixture(
    {
      "apps/expo/src/.expo/leaky.ts": 'export const host = "https://hark.fyi";\n',
    },
    ({ violations }) => {
      assert.equal(violations.length, 1);
      assert.match(violations[0], /apps\/expo\/src\/\.expo\/leaky\.ts.*hark\.fyi/);
    },
  );
});

test("catches lowercase Apple team ID", () => {
  withFixture(
    {
      "apps/expo/src/config.ts": 'export const team = "9g68smnheu";\n',
    },
    ({ violations }) => {
      assert.equal(violations.length, 1);
      assert.match(violations[0], /9G68SMNHEU/);
    },
  );
});

test("catches ryan.ceo and hark.fyi subdomains case-insensitively", () => {
  withFixture(
    {
      "apps/expo/src/a.ts": 'export const host = "https://api.Hark.Ryan.CEO/v1";\n',
      "apps/expo/src/b.ts": 'export const bare = "https://ryan.ceo";\n',
      "apps/expo/src/c.ts": 'export const fyi = "https://sub.HARK.FYI/docs";\n',
    },
    ({ violations }) => {
      assert.equal(violations.length, 3);
      assert.ok(
        violations.some((item) => item.includes("apps/expo/src/a.ts") && item.includes("ryan.ceo")),
      );
      assert.ok(
        violations.some((item) => item.includes("apps/expo/src/b.ts") && item.includes("ryan.ceo")),
      );
      assert.ok(
        violations.some((item) => item.includes("apps/expo/src/c.ts") && item.includes("hark.fyi")),
      );
    },
  );
});

test("catches upstream domains in the expo-widgets patch", () => {
  withFixture(
    {
      "patches/expo-widgets@1.0.0.patch": `${VALID_PATCH}// fallback https://sub.ryan.ceo/\n`,
    },
    ({ violations }) => {
      assert.equal(violations.length, 1);
      assert.match(violations[0], /expo-widgets@1\.0\.0\.patch.*ryan\.ceo/);
    },
  );
});

test("the repository itself passes fork boundary checks", () => {
  assert.deepEqual(checkForkBoundaries().violations, []);
});
