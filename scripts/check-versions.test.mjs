import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkVersions } from "./check-versions.mjs";

function fixture(version, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "shark-versions-"));
  const files = {
    "package.json": JSON.stringify({ name: "hark", version }),
    "apps/website/package.json": JSON.stringify({ name: "@hark/website", version }),
    "apps/expo/package.json": JSON.stringify({ name: "@hark/expo", version }),
    "packages/sharkctl/package.json": JSON.stringify({ name: "sharkctl", version }),
    "integrations/executor/package.json": JSON.stringify({ name: "@shuv/shark", version }),
    "apps/expo/app.config.ts": `export default () => ({\n    name: "SHark",\n    version: "${version}",\n});\n`,
    "apps/macos/project.yml": `targets:\n  SHarkMac:\n    settings:\n      base:\n        MARKETING_VERSION: ${version}\n        CURRENT_PROJECT_VERSION: 7\n`,
    "apps/macos/SHarkMac.xcodeproj/project.pbxproj": `MARKETING_VERSION = ${version};\nMARKETING_VERSION = ${version};\n`,
    "apps/macos/Resources/Info.plist":
      "<key>CFBundleShortVersionString</key>\n\t<string>$(MARKETING_VERSION)</string>\n<key>CFBundleVersion</key>\n\t<string>$(CURRENT_PROJECT_VERSION)</string>\n",
    "packages/shark-broker/src/adapters/codex-rpc.mjs": `clientInfo: { name: "shark_reply_broker", version: "${version}" },\n`,
    "skills/shark/SKILL.md": `---\nname: shark\ndescription: Synthetic.\nmetadata:\n  version: "${version}"\n---\n\nThis is\n  skill version \`${version}\`, reviewed with \`sharkctl\` \`${version}\`.\n`,
    ...overrides,
  };
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  }
  return root;
}

function withFixture(version, overrides, run) {
  const root = fixture(version, overrides);
  try {
    run(checkVersions(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("matching versions pass", () => {
  withFixture("2.3.4", {}, ({ product, problems }) => {
    assert.equal(product, "2.3.4");
    assert.deepEqual(problems, []);
  });
});

test("a drifted package version fails", () => {
  withFixture(
    "2.3.4",
    { "packages/sharkctl/package.json": JSON.stringify({ name: "sharkctl", version: "2.3.3" }) },
    ({ problems }) => {
      assert.deepEqual(problems, [
        "packages/sharkctl/package.json: package.json version is 2.3.3, expected 2.3.4",
      ]);
    },
  );
});

test("a drifted skill frontmatter version fails", () => {
  withFixture(
    "2.3.4",
    {
      "skills/shark/SKILL.md":
        '---\nname: shark\nmetadata:\n  version: "2.3.3"\n---\n\nThis is skill version `2.3.4`, reviewed with `sharkctl` `2.3.4`.\n',
    },
    ({ problems }) => {
      assert.deepEqual(problems, [
        "skills/shark/SKILL.md: skill frontmatter metadata.version is 2.3.3, expected 2.3.4",
      ]);
    },
  );
});

test("only a version key directly under skill metadata counts", () => {
  withFixture(
    "2.3.4",
    {
      "skills/shark/SKILL.md":
        '---\nname: shark\nmetadata:\n  internal:\n    version: "2.3.4"\n  version: "9.9.9"\n---\n\nThis is skill version `2.3.4`, reviewed with `sharkctl` `2.3.4`.\n',
    },
    ({ problems }) => {
      assert.deepEqual(problems, [
        "skills/shark/SKILL.md: skill frontmatter metadata.version is 9.9.9, expected 2.3.4",
      ]);
    },
  );
});

test("a drifted macOS marketing version and a hard-coded plist fail", () => {
  withFixture(
    "2.3.4",
    {
      "apps/macos/SHarkMac.xcodeproj/project.pbxproj":
        "MARKETING_VERSION = 2.3.4;\nMARKETING_VERSION = 1.0.0;\n",
      "apps/macos/Resources/Info.plist":
        "<key>CFBundleShortVersionString</key>\n\t<string>1.0</string>\n<key>CFBundleVersion</key>\n\t<string>1</string>\n",
    },
    ({ problems }) => {
      assert.deepEqual(problems, [
        "apps/macos/SHarkMac.xcodeproj/project.pbxproj: macOS MARKETING_VERSION is 1.0.0, expected 2.3.4",
        "apps/macos/Resources/Info.plist: macOS CFBundleShortVersionString is 1.0, expected $(MARKETING_VERSION)",
        "apps/macos/Resources/Info.plist: macOS CFBundleVersion is 1, expected $(CURRENT_PROJECT_VERSION)",
      ]);
    },
  );
});

test("a missing version declaration fails", () => {
  withFixture(
    "2.3.4",
    { "skills/shark/SKILL.md": "---\nname: shark\n---\n\nNo version here.\n" },
    ({ problems }) => {
      assert.equal(problems.length, 3);
      assert.ok(problems.every((problem) => problem.startsWith("skills/shark/SKILL.md: no ")));
    },
  );
});

test("a drifted iOS app version fails", () => {
  const config = (version) => `export default () => ({\n    version: "${version}",\n});\n`;
  withFixture("2.3.4", { "apps/expo/app.config.ts": config("1.0.0") }, ({ problems }) => {
    assert.deepEqual(problems, [
      "apps/expo/app.config.ts: Expo app version is 1.0.0, expected 2.3.4",
    ]);
  });
});

test("the repository's declared versions agree", () => {
  assert.deepEqual(checkVersions().problems, []);
});

test("non-TTY version and brand checks leave stale modules in place", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "shark-checks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(
    new URL("../pnpm-workspace.yaml", import.meta.url),
    join(cwd, "pnpm-workspace.yaml"),
  );
  const { packageManager, devDependencies } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  // Stub only the payload. The failure occurs in pnpm before either script runs.
  const scripts = { "brand:check": "echo brand-ok", "version:check": "echo version-ok" };
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "checks", private: true, packageManager, devDependencies, scripts }),
  );
  mkdirSync(join(cwd, "node_modules"));
  const metadata = join(cwd, "node_modules/.modules.yaml");
  const stale = JSON.stringify({
    layoutVersion: 5,
    storeDir: join(cwd, "old-store"),
    virtualStoreDir: ".pnpm",
  });
  writeFileSync(metadata, stale);
  const env = { ...process.env, pnpm_config_offline: "true" };
  delete env.CI;
  delete env.pnpm_config_verify_deps_before_run;
  for (const script of Object.keys(scripts)) {
    const result = spawnSync("pnpm", [script], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(result.stdout.includes(scripts[script].slice(5)));
    assert.equal(readFileSync(metadata, "utf8"), stale);
  }
});
