import type { AppDto } from "@hark/contracts";
import { type NativeStackNavigationOptions, Stack } from "expo-router";
import { memo } from "react";
import type { ColorSchemeName } from "react-native";
import { useDirectory } from "../../lib/app-directory";
import { openWebApp } from "../../lib/navigation";
import { groupAppsByTeam } from "../../lib/teams";
import { isDarkColor } from "../../lib/web-apps";
import { lightPalette, paletteForScheme, stackScreenOptionsForScheme } from "../../ui/tokens";
import { orderedApps } from "../keyboard-shortcuts";

/**
 * What the web app screen shows above the page:
 * - `none`: iPhone and compact windows, the chromeless contract.
 * - `close`: a transparent header with only a Close button (consent, and
 *   iPad while the app signs in or failed).
 * - `bar`: iPad regular width, the native navigation bar in the page's own
 *   colour with glass items.
 */
export type WebChrome = "none" | "close" | "bar";

/**
 * The screen's header options for one chrome. Each sets every key it uses,
 * because in-page options persist until something overwrites them.
 */
export function webHeaderOptions(
  chrome: WebChrome,
  bar: { color: string; title: string },
  scheme: ColorSchemeName = "light",
): NativeStackNavigationOptions {
  if (chrome === "none") return { headerShown: false };
  const activePalette = paletteForScheme(scheme);
  const stackOptions = stackScreenOptionsForScheme(scheme);
  if (chrome === "close") {
    return {
      headerShown: true,
      headerTransparent: true,
      headerStyle: {},
      headerTintColor: activePalette.label,
      headerBackVisible: false,
      title: "",
      scrollEdgeEffects: stackOptions.scrollEdgeEffects,
    };
  }
  return {
    headerShown: true,
    // Opaque on purpose: pages with fixed headers never slide under the bar.
    headerTransparent: false,
    headerStyle: { backgroundColor: bar.color },
    // Match contrast against the page's own bar background in both light and dark modes.
    headerTintColor: isDarkColor(bar.color) ? "#FFFFFF" : lightPalette.label,
    headerBackVisible: false,
    title: bar.title,
    scrollEdgeEffects: stackOptions.scrollEdgeEffects,
  };
}

export interface WebBarItemsProps {
  app: AppDto | null;
  /** False while signing in or after a failure: only Close is offered. */
  ready: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onClose: () => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onSafari: () => void;
  onInfo: () => void;
  onStopSigningIn: () => void;
}

/**
 * The iPad bar's glass items: Close on its own, then Back, Forward, and
 * Reload; on the right Open in Safari, App Info, Switch App, and More (Stop
 * Signing In). Memoized with stable callbacks: every new toolbar element
 * re-configures the native bar.
 */
export const WebBarItems = memo(function WebBarItems({
  app,
  ready,
  canGoBack,
  canGoForward,
  onClose,
  onBack,
  onForward,
  onReload,
  onSafari,
  onInfo,
  onStopSigningIn,
}: WebBarItemsProps) {
  const directory = useDirectory();
  const apps = orderedApps(directory);
  const groups = groupAppsByTeam(directory?.apps ?? [], directory?.teams ?? []);
  const teamGroupsWithApps = groups.teams.filter((group) => group.apps.length > 0);
  const switchTo = (id: string) => {
    if (app && id !== app.id) openWebApp(id);
  };
  return (
    <>
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          accessibilityLabel="Back to SHark"
          icon="xmark"
          onPress={onClose}
          separateBackground
        />
        <Stack.Toolbar.Button
          accessibilityLabel="Back"
          disabled={!canGoBack}
          hidden={!ready}
          icon="chevron.backward"
          onPress={onBack}
        />
        <Stack.Toolbar.Button
          accessibilityLabel="Forward"
          disabled={!canGoForward}
          hidden={!ready}
          icon="chevron.forward"
          onPress={onForward}
        />
        <Stack.Toolbar.Button
          accessibilityLabel="Reload"
          hidden={!ready}
          icon="arrow.clockwise"
          onPress={onReload}
        />
      </Stack.Toolbar>
      {ready && app ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            accessibilityLabel="Open in Safari"
            icon="safari"
            onPress={onSafari}
          />
          <Stack.Toolbar.Button accessibilityLabel="App Info" icon="info.circle" onPress={onInfo} />
          {apps.length > 1 ? (
            <Stack.Toolbar.Menu
              accessibilityLabel="Switch App"
              icon="square.grid.2x2"
              title="Switch App"
            >
              {groups.personal.length > 0 ? (
                <Stack.Toolbar.Menu
                  inline
                  title={teamGroupsWithApps.length > 0 ? "Yours" : undefined}
                >
                  {groups.personal.map((item) => (
                    <Stack.Toolbar.MenuAction
                      isOn={item.id === app.id}
                      key={item.id}
                      onPress={() => switchTo(item.id)}
                    >
                      {item.name}
                    </Stack.Toolbar.MenuAction>
                  ))}
                </Stack.Toolbar.Menu>
              ) : null}
              {teamGroupsWithApps.map((group) => (
                <Stack.Toolbar.Menu inline key={group.team.id} title={group.team.name}>
                  {group.apps.map((item) => (
                    <Stack.Toolbar.MenuAction
                      isOn={item.id === app.id}
                      key={item.id}
                      onPress={() => switchTo(item.id)}
                    >
                      {item.name}
                    </Stack.Toolbar.MenuAction>
                  ))}
                </Stack.Toolbar.Menu>
              ))}
            </Stack.Toolbar.Menu>
          ) : null}
          <Stack.Toolbar.Menu accessibilityLabel="More" icon="ellipsis">
            <Stack.Toolbar.MenuAction
              destructive
              icon="person.crop.circle.badge.xmark"
              onPress={onStopSigningIn}
            >
              Stop Signing In
            </Stack.Toolbar.MenuAction>
          </Stack.Toolbar.Menu>
        </Stack.Toolbar>
      ) : null}
    </>
  );
});
