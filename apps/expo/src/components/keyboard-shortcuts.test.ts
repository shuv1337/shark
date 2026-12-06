import type { AppDto } from "@hark/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  setKeyCommands: vi.fn(),
  cleanups: [] as Array<() => void>,
  pathname: "/web/app_1",
}));

vi.mock("react", () => ({
  useEffect: (effect: () => undefined | (() => void)) => {
    const cleanup = effect();
    if (typeof cleanup === "function") state.cleanups.push(cleanup);
  },
  useRef: <T>(initial: T) => ({ current: initial }),
}));

vi.mock("expo-router", () => ({
  usePathname: () => state.pathname,
  useRootNavigationState: () => ({
    routes: [{ state: { index: 0, routes: [{ name: "(tabs)" }] } }],
  }),
}));

vi.mock("../lib/app-directory", () => ({
  useDirectory: () => ({
    apps: [
      {
        id: "app_1",
        name: "Status",
        url: "https://status.example.test",
        iconUrl: null,
        consentRequired: false,
        consentedAt: null,
        teamId: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    teams: [],
    oncall: null,
    unread: 0,
    waiting: 0,
  }),
}));

vi.mock("../lib/key-commands", () => ({
  setKeyCommands: (...args: unknown[]) => state.setKeyCommands(...args),
  onKeyCommand: () => () => {},
}));

vi.mock("../lib/navigation", () => ({
  escapeTopSheet: vi.fn(),
  goTo: vi.fn(),
  openWebApp: vi.fn(),
  SHEET_ROUTES: new Set(["apps/[id]", "pages/[id]", "join/[code]", "settings"]),
}));

import { buildKeyCommands, KeyboardShortcuts } from "./keyboard-shortcuts";

afterEach(() => {
  state.setKeyCommands.mockReset();
  state.cleanups.length = 0;
  state.pathname = "/web/app_1";
});

describe("KeyboardShortcuts", () => {
  it("never advertises unhandled web shortcuts and clears native commands on unmount", () => {
    const app = { id: "app_1", name: "Status" } as AppDto;
    const withoutSheet = buildKeyCommands([app], false);
    const ids = withoutSheet.map((command) => command.id);
    expect(ids).toEqual(["apps", "app:app_1", "inbox", "settings"]);
    expect(ids).not.toContain("reload");
    expect(ids).not.toContain("back");
    expect(ids).not.toContain("forward");
    expect(ids).not.toContain("close");

    const withSheet = buildKeyCommands([app], true);
    expect(withSheet.map((command) => command.id)).toEqual([
      "apps",
      "app:app_1",
      "inbox",
      "settings",
      "closeSheet",
      "closeSheetW",
    ]);

    // Mounting KeyboardShortcuts on a /web/ route installs only handled shortcuts,
    // and unmounting clears native commands via setKeyCommands([]).
    KeyboardShortcuts();
    expect(state.setKeyCommands).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: "apps" }),
        expect.objectContaining({ id: "app:app_1" }),
        expect.objectContaining({ id: "inbox" }),
        expect.objectContaining({ id: "settings" }),
      ]),
    );
    const installed =
      (state.setKeyCommands.mock.calls[0]?.[0] as Array<{ id: string }> | undefined) ?? [];
    const installedIds = installed.map((item) => item.id);
    expect(installedIds).not.toContain("reload");
    expect(installedIds).not.toContain("back");
    expect(installedIds).not.toContain("forward");
    expect(installedIds).not.toContain("close");

    for (const cleanup of state.cleanups) cleanup();
    expect(state.setKeyCommands).toHaveBeenLastCalledWith([]);
  });
});
