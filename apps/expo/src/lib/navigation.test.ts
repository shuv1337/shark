import { afterEach, describe, expect, it, vi } from "vitest";

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  canGoBack: vi.fn(() => false),
  canDismiss: vi.fn(() => false),
  dismissAll: vi.fn(),
}));

vi.mock("expo-router", () => ({
  router: routerMock,
  useNavigationContainerRef: () => ({
    getRootState: () => undefined,
    dispatch: vi.fn(),
    addListener: () => () => {},
  }),
}));

vi.mock("expo-router/react-navigation", () => ({
  CommonActions: {
    navigate: (payload: unknown) => ({ type: "NAVIGATE", payload }),
    reset: (payload: unknown) => ({ type: "RESET", payload }),
  },
  StackActions: {
    pop: (count?: number) => ({ type: "POP", payload: { count } }),
  },
}));

vi.mock("react-native", () => ({
  Dimensions: { get: () => ({ width: 393, height: 852 }) },
  Platform: { OS: "ios", isPad: false },
}));

import { redirectSystemPath } from "../../app/+native-intent";
import {
  cancelPendingNavigation,
  destinationPath,
  followLink,
  goTo,
  linkWhileRunning,
  nextStackEpoch,
  normalizeSystemPath,
  rootTransitionEnded,
  SHEET_ROUTES,
  setCurrentPath,
  setNavigationRef,
  type TabLink,
  tabLinkOf,
  tabNavigatorCount,
} from "./navigation";

afterEach(() => {
  vi.clearAllMocks();
  setNavigationRef(null);
  setCurrentPath("/inbox");
});

const URL_TABLE: Array<{
  path: string;
  initialPath: string;
  runningPath: string;
  tabLink: TabLink | null;
}> = [
  {
    path: "/inbox",
    initialPath: "/inbox",
    runningPath: "/inbox",
    tabLink: { tab: "(inbox)" },
  },
  {
    path: "/history",
    initialPath: "/history",
    runningPath: "/history",
    tabLink: { tab: "(inbox)", screen: { name: "history", params: {} } },
  },
  {
    path: "/activity",
    initialPath: "/activity",
    runningPath: "/activity",
    tabLink: { tab: "(inbox)", screen: { name: "activity", params: {} } },
  },
  {
    path: "/reply/req_1",
    initialPath: "/reply/req_1",
    runningPath: "/reply/req_1",
    tabLink: null,
  },
  {
    path: "/inbox-detail?id=ibox%3Aevent%3A1",
    initialPath: "/inbox-detail?id=ibox%3Aevent%3A1",
    runningPath: "/inbox-detail?id=ibox%3Aevent%3A1",
    tabLink: { tab: "(inbox)", screen: { name: "inbox-detail", params: { id: "ibox:event:1" } } },
  },
  {
    path: "/notification-detail",
    initialPath: "/notification-detail",
    runningPath: "/notification-detail",
    tabLink: { tab: "(inbox)", screen: { name: "notification-detail", params: {} } },
  },
  {
    path: "/projects",
    initialPath: "/inbox",
    runningPath: "/inbox",
    tabLink: { tab: "(inbox)" },
  },
  {
    path: "/project/x",
    initialPath: "/project/x",
    runningPath: "/project/x",
    tabLink: { tab: "(inbox)", screen: { name: "project/[project]", params: { project: "x" } } },
  },
  {
    path: "/notification/x",
    initialPath: "/notification/x",
    runningPath: "/notification/x",
    tabLink: { tab: "(inbox)", screen: { name: "notification/[id]", params: { id: "x" } } },
  },
  {
    path: "/apps",
    initialPath: "/apps",
    runningPath: "/apps",
    tabLink: { tab: "(apps)" },
  },
  {
    path: "/apps/x",
    initialPath: "/apps/x",
    runningPath: "/apps/x",
    tabLink: null,
  },
  {
    path: "/web/x?url=https%3A%2F%2Fexample.com",
    initialPath: "/web/x?url=https%3A%2F%2Fexample.com",
    runningPath: "/web/x?url=https%3A%2F%2Fexample.com",
    tabLink: null,
  },
  {
    path: "/teams",
    initialPath: "/teams",
    runningPath: "/teams",
    tabLink: { tab: "(teams)" },
  },
  {
    path: "/teams/x",
    initialPath: "/teams/x",
    runningPath: "/teams/x",
    tabLink: { tab: "(teams)", screen: { name: "teams/[id]", params: { id: "x" } } },
  },
  {
    path: "/oncall?team=t1",
    initialPath: "/oncall?team=t1",
    runningPath: "/oncall?team=t1",
    tabLink: { tab: "(teams)", screen: { name: "oncall", params: { team: "t1" } } },
  },
  {
    path: "/pages/x?intent=escalate",
    initialPath: "/pages/x?intent=escalate",
    runningPath: "/pages/x?intent=escalate",
    tabLink: null,
  },
  {
    path: "/join/x",
    initialPath: "/join/x",
    runningPath: "/join/x",
    tabLink: null,
  },
  {
    path: "/settings",
    initialPath: "/settings",
    runningPath: "/settings",
    tabLink: null,
  },
  {
    path: "/settings/app-icon",
    initialPath: "/settings/app-icon",
    runningPath: "/settings/app-icon",
    tabLink: null,
  },
  {
    path: "/settings/deliveries",
    initialPath: "/settings/deliveries",
    runningPath: "/settings/deliveries",
    tabLink: null,
  },
  {
    path: "/home",
    initialPath: "/home",
    runningPath: "/inbox",
    tabLink: null,
  },
  {
    path: "/la-lab",
    initialPath: "/la-lab",
    runningPath: "/la-lab",
    tabLink: null,
  },
];

function withScheme(scheme: "shark" | "hark", path: string): string {
  return `${scheme}://${path.replace(/^\/+/, "")}`;
}

describe("navigation URL table", () => {
  it("treats reply/[id] as a root sheet route", () => {
    expect(SHEET_ROUTES.has("reply/[id]")).toBe(true);
  });

  it.each(URL_TABLE)(
    "routes $path consistently across bare, shark://, and hark:// forms",
    ({ path, initialPath, runningPath, tabLink }) => {
      setCurrentPath("/inbox");

      expect(normalizeSystemPath(path)).toBe(initialPath);
      expect(linkWhileRunning(path)).toBe(runningPath);
      expect(tabLinkOf(path)).toEqual(tabLink);
      expect(redirectSystemPath({ path, initial: true })).toBe(initialPath);

      for (const scheme of ["shark", "hark"] as const) {
        const url = withScheme(scheme, path);
        const expectedInitial = withScheme("shark", initialPath);
        const expectedRunning = withScheme("shark", runningPath);

        expect(normalizeSystemPath(url)).toBe(expectedInitial);
        expect(linkWhileRunning(url)).toBe(expectedRunning);
        expect(tabLinkOf(url)).toEqual(tabLink);
        expect(redirectSystemPath({ path: url, initial: true })).toBe(expectedInitial);
      }
    },
  );

  it("handles bare /inbox-detail and /oncall without query parameters", () => {
    expect(tabLinkOf("/inbox-detail")).toEqual({
      tab: "(inbox)",
      screen: { name: "inbox-detail", params: {} },
    });
    expect(tabLinkOf("shark://inbox-detail")).toEqual({
      tab: "(inbox)",
      screen: { name: "inbox-detail", params: {} },
    });
    expect(tabLinkOf("hark://oncall")).toEqual({
      tab: "(teams)",
      screen: { name: "oncall", params: {} },
    });
  });

  it("leaves launch-chain links untouched on Sign In and Set Up, and rewrites to inbox while signed in", () => {
    for (const launch of ["shark://", "hark://", "shark://home", "hark://home", "/home"]) {
      setCurrentPath("/");
      expect(linkWhileRunning(launch)).toBe(normalizeSystemPath(launch));

      setCurrentPath("/home");
      expect(linkWhileRunning(launch)).toBe(normalizeSystemPath(launch));

      setCurrentPath("/inbox");
      expect(linkWhileRunning(launch)).toMatch(/^(?:shark:\/\/|\/)inbox$/);
    }
  });

  it("drops tab links on Sign In / Set Up via goTo while allowing invites", () => {
    setCurrentPath("/");
    goTo("/inbox");
    expect(routerMock.push).not.toHaveBeenCalled();

    goTo({ pathname: "/join/[code]", params: { code: "abc123" } });
    expect(routerMock.push).toHaveBeenCalledWith("/join/abc123");
  });

  it("replaces an open web app when opening another web app", () => {
    setCurrentPath("/web/app_first");
    goTo({ pathname: "/web/[id]", params: { id: "app_second", url: "https://example.com/a" } });
    expect(routerMock.replace).toHaveBeenCalledWith(
      "/web/app_second?url=https%3A%2F%2Fexample.com%2Fa",
    );
  });

  it("formats object destinations and counts nested tab navigators", () => {
    expect(
      destinationPath({ pathname: "/pages/[id]", params: { id: "page_1", intent: "escalate" } }),
    ).toBe("/pages/page_1?intent=escalate");
    expect(
      tabNavigatorCount({
        routes: [{ name: "__root", state: { routes: [{ name: "(tabs)" }] } }],
      }),
    ).toBe(1);
  });

  it("retains and delivers root-screen query params (e.g. /apps?team=…) whether the tab is mounted or not", () => {
    expect(tabLinkOf("/apps?team=team_previewacme01")).toEqual({
      tab: "(apps)",
      params: { team: "team_previewacme01" },
    });
    expect(tabLinkOf("hark://apps?team=team_previewacme01")).toEqual({
      tab: "(apps)",
      params: { team: "team_previewacme01" },
    });

    // Case 1: (apps) tab has not been mounted yet (no child stack state).
    const dispatchUnmounted = vi.fn();
    setNavigationRef({
      dispatch: dispatchUnmounted,
      getRootState: () => ({
        key: "container",
        routes: [
          {
            name: "__root",
            state: {
              key: "root-stack",
              index: 0,
              routes: [
                {
                  name: "(tabs)",
                  state: {
                    key: "tabs-nav",
                    index: 0,
                    routes: [
                      {
                        name: "(inbox)",
                        state: { key: "inbox-stack", index: 0, routes: [{ name: "inbox" }] },
                      },
                      { name: "(apps)" },
                      { name: "(teams)" },
                    ],
                  },
                },
              ],
            },
          },
        ],
      }),
    });

    goTo({ pathname: "/apps", params: { team: "team_previewacme01" } });
    expect(dispatchUnmounted).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "(apps)",
        params: { screen: "apps/index", params: { team: "team_previewacme01" } },
      },
      target: "tabs-nav",
    });

    // Case 2: (apps) tab is already mounted at its root screen with no team param.
    const dispatchMounted = vi.fn();
    setNavigationRef({
      dispatch: dispatchMounted,
      getRootState: () => ({
        key: "container",
        routes: [
          {
            name: "__root",
            state: {
              key: "root-stack",
              index: 0,
              routes: [
                {
                  name: "(tabs)",
                  state: {
                    key: "tabs-nav",
                    index: 1,
                    routes: [
                      {
                        name: "(inbox)",
                        state: { key: "inbox-stack", index: 0, routes: [{ name: "inbox" }] },
                      },
                      {
                        name: "(apps)",
                        state: {
                          key: "apps-stack",
                          index: 0,
                          routes: [{ key: "apps-root-1", name: "apps/index", params: {} }],
                        },
                      },
                      { name: "(teams)" },
                    ],
                  },
                },
              ],
            },
          },
        ],
      }),
    });

    expect(followLink("shark://apps?team=team_previewacme01")).toBeNull();
    expect(dispatchMounted).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: { name: "(apps)" },
      target: "tabs-nav",
    });
    expect(dispatchMounted).toHaveBeenCalledWith({
      type: "RESET",
      payload: expect.objectContaining({
        key: "apps-stack",
        index: 0,
        routes: [
          expect.objectContaining({
            key: "apps-root-1",
            name: "apps/index",
            params: { team: "team_previewacme01" },
          }),
        ],
        preloadedRoutes: [],
      }),
      target: "apps-stack",
    });
  });

  it("bumps root stack epoch only when a previously signed-in user leaves or switches", () => {
    // Sign-in or cold launch keeps epoch (SignInScreen stays mounted during Apple token exchange).
    expect(nextStackEpoch(null, "user_a", 0)).toBe(0);
    expect(nextStackEpoch(undefined, "user_a", 0)).toBe(0);
    // Same user keeps epoch.
    expect(nextStackEpoch("user_a", "user_a", 0)).toBe(0);
    // Sign-out (A -> null) and direct switch (A -> B) bump epoch.
    expect(nextStackEpoch("user_a", null, 0)).toBe(1);
    expect(nextStackEpoch("user_a", "user_b", 0)).toBe(1);
    // Pending session never bumps epoch.
    expect(nextStackEpoch("user_a", undefined, 2)).toBe(2);
  });

  it("drops deferred afterSheets navigation when invalidated by account exit before the sheet finishes closing", async () => {
    const dispatch = vi.fn();
    setNavigationRef({
      dispatch,
      getRootState: () => ({
        key: "container",
        routes: [
          {
            name: "__root",
            state: {
              key: "root-stack",
              index: 1,
              routes: [{ name: "(tabs)" }, { key: "settings-sheet-key", name: "settings" }],
            },
          },
        ],
      }),
    });

    let generation = 1;
    const acceptedGen = generation;
    // Tap accepted while Settings sheet is open: goTo starts closing sheet and defers navigation.
    goTo("/web/app_user_a", { shouldProceed: () => generation === acceptedGen });
    expect(dispatch).toHaveBeenCalledWith({
      type: "POP",
      payload: { count: undefined },
      target: "root-stack",
    });
    expect(routerMock.push).not.toHaveBeenCalled();

    // Sign-out happens before the sheet finishes closing.
    generation = 2;
    cancelPendingNavigation();

    // Sheet transition finishes after sign-out -> deferred navigation must be dropped.
    rootTransitionEnded("settings-sheet-key", true);
    await Promise.resolve();
    await Promise.resolve();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});
