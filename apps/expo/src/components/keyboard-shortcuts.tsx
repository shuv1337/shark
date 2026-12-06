import type { AppDto } from "@hark/contracts";
import { usePathname, useRootNavigationState } from "expo-router";
import { useEffect, useRef } from "react";
import { type Directory, useDirectory } from "../lib/app-directory";
import { type KeyCommand, onKeyCommand, setKeyCommands } from "../lib/key-commands";
import { escapeTopSheet, goTo, openWebApp, SHEET_ROUTES } from "../lib/navigation";
import { groupAppsByTeam } from "../lib/teams";

/** Web apps in launcher order: your own, then each team's. */
export function orderedApps(directory: Directory | null): AppDto[] {
  if (!directory) return [];
  const grouped = groupAppsByTeam(directory.apps, directory.teams ?? []);
  return [...grouped.personal, ...grouped.teams.flatMap((team) => team.apps)];
}

/** Builds the native hardware keyboard shortcut list for the current UI state. */
export function buildKeyCommands(
  apps: AppDto[],
  sheetOnTop: boolean,
  inWebApp = false,
): KeyCommand[] {
  const commands: KeyCommand[] = [
    { id: "apps", input: "0", modifiers: ["command"], title: "Apps" },
    ...apps.map((app, index) => ({
      id: `app:${app.id}`,
      input: String(index + 1),
      modifiers: ["command"] as KeyCommand["modifiers"],
      title: app.name,
    })),
    { id: "inbox", input: "i", modifiers: ["command", "shift"], title: "Inbox" },
    { id: "settings", input: ",", modifiers: ["command"], title: "Settings" },
  ];
  if (sheetOnTop) {
    commands.push(
      { id: "closeSheet", input: "escape", modifiers: [], title: "Close" },
      { id: "closeSheetW", input: "w", modifiers: ["command"], title: "Close" },
    );
  } else if (inWebApp) {
    commands.push(
      { id: "reload", input: "r", modifiers: ["command"], title: "Reload" },
      { id: "back", input: "[", modifiers: ["command"], title: "Back" },
      { id: "forward", input: "]", modifiers: ["command"], title: "Forward" },
      { id: "close", input: "w", modifiers: ["command"], title: "Back to SHark" },
    );
  }
  return commands;
}

/**
 * Hardware keyboard shortcuts on iPad (hold ⌘ to list them): ⌘0 Apps, ⌘1–9
 * the first nine web apps, ⇧⌘I Inbox, ⌘, Settings; inside a web app also ⌘R,
 * ⌘[, ⌘], and ⌘W (handled by `web/[id]`); with a sheet up, Esc and ⌘W close it.
 */
export function KeyboardShortcuts() {
  const pathname = usePathname();
  const directory = useDirectory();
  const stackState = useRootNavigationState()?.routes?.[0]?.state;
  const topRoute = stackState?.routes?.[stackState.index ?? 0]?.name;
  const sheetOnTop = topRoute !== undefined && SHEET_ROUTES.has(topRoute);
  const inWebApp = pathname.startsWith("/web/");
  const apps = orderedApps(directory).slice(0, 9);
  const appKey = apps.map((app) => `${app.id}:${app.name}`).join("|");

  // biome-ignore lint/correctness/useExhaustiveDependencies: appKey stands in for apps.
  useEffect(() => {
    setKeyCommands(buildKeyCommands(apps, sheetOnTop, inWebApp));
  }, [appKey, inWebApp, sheetOnTop]);

  useEffect(() => {
    return () => {
      setKeyCommands([]);
    };
  }, []);

  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  // biome-ignore lint/correctness/useExhaustiveDependencies: appKey stands in for apps.
  useEffect(() => {
    const subscriptions = [
      onKeyCommand("apps", () => goTo("/apps")),
      onKeyCommand("inbox", () => goTo("/inbox")),
      onKeyCommand("closeSheet", () => void escapeTopSheet()),
      onKeyCommand("closeSheetW", () => void escapeTopSheet()),
      onKeyCommand("settings", () => {
        if (!pathRef.current.startsWith("/settings")) goTo("/settings");
      }),
      ...apps.map((app) => onKeyCommand(`app:${app.id}`, () => openWebApp(app.id))),
    ];
    return () => {
      for (const unsubscribe of subscriptions) unsubscribe();
    };
  }, [appKey]);

  return null;
}
