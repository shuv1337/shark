import { createRequire } from "node:module";
import type { ConfigContext } from "expo/config";
import { afterEach, describe, expect, it } from "vitest";
import createConfig from "./app.config";

const require = createRequire(import.meta.url);
const SHARK_EAS_PROJECT_ID = "af59c084-62af-40bd-b679-2d05bafa4746";
const originalProjectId = process.env.EAS_PROJECT_ID;
const originalBuildProfile = process.env.EAS_BUILD_PROFILE;

afterEach(() => {
  if (originalProjectId === undefined) delete process.env.EAS_PROJECT_ID;
  else process.env.EAS_PROJECT_ID = originalProjectId;

  if (originalBuildProfile === undefined) delete process.env.EAS_BUILD_PROFILE;
  else process.env.EAS_BUILD_PROFILE = originalBuildProfile;
});

describe("Expo application config", () => {
  it("targets iOS 26.0 in both ios.deploymentTarget and expo-build-properties", () => {
    delete process.env.EAS_PROJECT_ID;
    delete process.env.EAS_BUILD_PROFILE;

    const config = createConfig({ config: {} } as ConfigContext);

    expect(config.version).toBe("1.0.0");
    expect(config.scheme).toEqual(["shark", "hark"]);
    expect(config.userInterfaceStyle).toBe("automatic");
    expect(config.ios?.deploymentTarget).toBe("26.0");
    expect(config.plugins).toContainEqual([
      "expo-build-properties",
      { ios: { deploymentTarget: "26.0" } },
    ]);
  });

  it("embeds SHark operator-owned IDs, App Group, and EAS project ID", () => {
    delete process.env.EAS_PROJECT_ID;
    delete process.env.EAS_BUILD_PROFILE;

    const config = createConfig({ config: {} } as ConfigContext);

    expect(config.ios?.bundleIdentifier).toBe("dev.shuv.shark");
    expect(config.extra).toMatchObject({ eas: { projectId: SHARK_EAS_PROJECT_ID } });
    expect(config.plugins).toContainEqual([
      "expo-notifications",
      { enableBackgroundRemoteNotifications: true },
    ]);
    expect(config.plugins).toContainEqual([
      "expo-widgets",
      expect.objectContaining({
        bundleIdentifier: "dev.shuv.shark.widgets",
        groupIdentifier: "group.dev.shuv.shark",
      }),
    ]);
  });

  it("keeps notification-service at iOS 16.4 and Watch at watchOS 9.4 with SHark IDs", () => {
    const notificationService = require("./targets/notification-service/expo-target.config.js") as {
      bundleIdentifier: string;
      deploymentTarget: string;
    };
    const watchTarget = require("./targets/watch/expo-target.config.js") as {
      bundleIdentifier: string;
      deploymentTarget: string;
      entitlements: Record<string, unknown>;
    };

    expect(notificationService.bundleIdentifier).toBe("dev.shuv.shark.notification-service");
    expect(notificationService.deploymentTarget).toBe("16.4");
    expect(watchTarget.bundleIdentifier).toBe("dev.shuv.shark.watchkitapp");
    expect(watchTarget.deploymentTarget).toBe("9.4");
    expect(watchTarget.entitlements["com.apple.security.application-groups"]).toEqual([
      "group.dev.shuv.shark",
    ]);
  });

  it("enables iPad support and all iPad orientations unconditionally", () => {
    const config = createConfig({ config: {} } as ConfigContext);
    expect(config.ios?.supportsTablet).toBe(true);
    expect(config.ios?.infoPlist?.["UISupportedInterfaceOrientations~ipad"]).toEqual([
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ]);
  });
});
