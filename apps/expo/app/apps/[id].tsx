import type { AppDto, TeamDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, findNodeHandle, StyleSheet, View } from "react-native";
import { AppIcon } from "../../src/components/app-icon";
import { ApiError, api } from "../../src/lib/api";
import {
  evictAppFromDirectory,
  getDirectoryGeneration,
  refreshDirectory,
  useDirectory,
} from "../../src/lib/app-directory";
import { useSession } from "../../src/lib/auth";
import { formatDateTime } from "../../src/lib/dates";
import { alertFailure, haptic } from "../../src/lib/haptics";
import { previewApps, previewViewer } from "../../src/lib/inbox-preview";
import { leaveSheetThenPush } from "../../src/lib/navigation";
import { cacheApps, cachedApp, hostOf } from "../../src/lib/web-apps";
import { clearWebsiteDataForOrigin } from "../../src/lib/website-data";
import { spoken } from "../../src/ui/a11y";
import { Button } from "../../src/ui/button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../src/ui/empty-state";
import {
  ActionRow,
  LabeledRow,
  List,
  Section,
  SwitchRow,
  useBreakable,
  useLeadingAbove,
  useStackedRows,
} from "../../src/ui/list";
import { Text } from "../../src/ui/text";
import { metrics, space } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
const ICON_SIZE = 60;

type LoadFailure = "network" | "other" | "missing";

/**
 * App Info: a form sheet from an app's long-press menu, the web app's SHark
 * menu, or its iPad bar. Shows who added the app and when, what it may know
 * about you, and sharing, sign-in, and removal controls. Every async load and
 * mutation checks the active account generation before writing state or cache.
 */
export default function AppInfoSheet() {
  const { id, from } = useLocalSearchParams<{ id: string; from?: string }>();
  const appId = String(id);
  const router = useRouter();
  const stacked = useStackedRows();
  const breakable = useBreakable();
  const above = useLeadingAbove();
  const { data: session } = useSession();
  const directory = useDirectory();
  const teams: TeamDto[] = directory?.teams ?? [];
  const viewerName = simulatorPreview ? previewViewer.name : session?.user.name;
  const [app, setApp] = useState<AppDto | null>(() => cachedApp(appId) ?? null);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [moving, setMoving] = useState(false);
  const shareRow = useRef<View>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(() => {
    const generation = getDirectoryGeneration();
    if (simulatorPreview) {
      const preview = cachedApp(appId) ?? previewApps.find((item) => item.id === appId);
      if (preview) setApp(preview);
      else setFailure("missing");
      return;
    }
    void api
      .getApp(appId)
      .then((result) => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        cacheApps([result.app], generation);
        setApp(result.app);
        setFailure(null);
      })
      .catch((cause: unknown) => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        if (cause instanceof ApiError && cause.status === 404) {
          // Authoritative 404: evict stale cached entry and render "App Unavailable"
          // ahead of any cached content.
          evictAppFromDirectory(appId, generation);
          setApp(null);
          setFailure("missing");
        } else {
          setFailure(isNetworkError(cause) ? "network" : "other");
        }
      });
  }, [appId]);

  useEffect(() => {
    load();
  }, [load]);

  const close = () => {
    if (router.canGoBack()) router.back();
    else router.dismissTo("/apps");
  };

  const open = () => {
    // From the web app's own menu, "Open" just goes back to it.
    if (from === "web") close();
    else leaveSheetThenPush({ pathname: "/web/[id]", params: { id: appId } });
  };

  /** Keeps the Apps grid, shortcuts, and the web app's cache in step. */
  const changed = (next: AppDto, generation: number) => {
    if (!mounted.current || generation !== getDirectoryGeneration()) return;
    cacheApps([next], generation);
    setApp(next);
    void refreshDirectory().catch(() => {});
  };

  const updateSharing = async (change: { shareName?: boolean; shareEmail?: boolean }) => {
    if (!app || saving) return;
    const generation = getDirectoryGeneration();
    const previous = app;
    const optimistic = { ...app, ...change };
    setApp(optimistic);
    if (simulatorPreview) {
      cacheApps([optimistic], generation);
      return;
    }
    setSaving(true);
    try {
      const result = await api.updateAppSharing(app.id, change);
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      cacheApps([result.app], generation);
      setApp(result.app);
    } catch (cause) {
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      setApp(previous);
      alertFailure("Couldn’t Save", cause);
    } finally {
      if (mounted.current && generation === getDirectoryGeneration()) {
        setSaving(false);
      }
    }
  };

  const stopSigningIn = () => {
    if (!app) return;
    const targetApp = app;
    Alert.alert(
      `Stop Signing In to ${targetApp.name}?`,
      `SHark will stop sending passes to ${hostOf(targetApp.origin)}. You’ll be asked again the next time you open it.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop Signing In",
          style: "destructive",
          onPress: () => {
            const generation = getDirectoryGeneration();
            if (simulatorPreview) {
              changed({ ...targetApp, consentedAt: null }, generation);
              return;
            }
            void Promise.all([
              api.revokeApp(targetApp.id),
              clearWebsiteDataForOrigin(targetApp.origin),
            ])
              .then(([result]) => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                haptic.success();
                changed(result.app, generation);
              })
              .catch((cause: unknown) => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                alertFailure("Couldn’t Stop Signing In", cause);
              });
          },
        },
      ],
    );
  };

  const moveTo = (team: TeamDto | null) => {
    if (!app || moving) return;
    const targetApp = app;
    const run = () => {
      const generation = getDirectoryGeneration();
      if (simulatorPreview) {
        changed(
          {
            ...targetApp,
            team: team ? { id: team.id, name: team.name } : null,
            addedBy: viewerName ?? null,
          },
          generation,
        );
        return;
      }
      setMoving(true);
      void api
        .shareApp(targetApp.id, { teamId: team?.id ?? null, ...(team ? { notify: true } : {}) })
        .then((result) => {
          if (!mounted.current || generation !== getDirectoryGeneration()) return;
          haptic.success();
          changed(result.app, generation);
        })
        .catch((cause: unknown) => {
          if (!mounted.current || generation !== getDirectoryGeneration()) return;
          alertFailure(team ? "Couldn’t Share App" : "Couldn’t Move App", cause);
        })
        .finally(() => {
          if (mounted.current && generation === getDirectoryGeneration()) {
            setMoving(false);
          }
        });
    };
    if (team) {
      Alert.alert(
        `Share ${targetApp.name} with ${team.name}?`,
        `Everyone on ${team.name} sees it on their home screen and gets a notification. Each person approves sign-in and chooses what to share for themselves.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Share", onPress: run },
        ],
      );
    } else {
      Alert.alert(
        `Move ${targetApp.name} to Your Apps?`,
        `It disappears for everyone else on ${targetApp.team?.name ?? "the team"}.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Move", style: "destructive", onPress: run },
        ],
      );
    }
  };

  const chooseTeam = () => {
    const [onlyTeam] = teams;
    if (teams.length === 1 && onlyTeam) return moveTo(onlyTeam);
    const anchor = shareRow.current ? findNodeHandle(shareRow.current) : null;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "Share with a Team",
        options: [...teams.map((team) => team.name), "Cancel"],
        cancelButtonIndex: teams.length,
        ...(anchor ? { anchor } : {}),
      },
      (index) => {
        const team = teams[index];
        if (team) moveTo(team);
      },
    );
  };

  const remove = () => {
    if (!app) return;
    const targetApp = app;
    Alert.alert(
      targetApp.team
        ? `Remove ${targetApp.name} from ${targetApp.team.name}?`
        : `Remove ${targetApp.name}?`,
      targetApp.team
        ? `It disappears for everyone on ${targetApp.team.name}. Agents can add it again later.`
        : "It disappears from SHark on every device. Agents can add it again later.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            const generation = getDirectoryGeneration();
            if (simulatorPreview) {
              router.dismissTo("/apps");
              return;
            }
            void api
              .removeApp(targetApp.id)
              .then(() => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                haptic.success();
                void refreshDirectory().catch(() => {});
                router.dismissTo("/apps");
              })
              .catch((cause: unknown) => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                alertFailure("Couldn’t Remove App", cause);
              });
          },
        },
      ],
    );
  };

  const canShare = Boolean(app && !app.team && teams.length > 0);
  const canMoveBack = Boolean(app?.team && viewerName && app.addedBy === viewerName);
  const consented = Boolean(app?.consentedAt);

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Screen options={{ title: "App Info" }} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button accessibilityLabel="Close" icon="xmark" onPress={close} />
      </Stack.Toolbar>
      <List>
        {failure === "missing" ? (
          <EmptyState
            message="It was removed, or you no longer have access to it."
            symbol="square.grid.2x2"
            title="App Unavailable"
          />
        ) : !app ? (
          failure ? (
            <ErrorState
              network={failure === "network"}
              onRetry={() => {
                setFailure(null);
                load();
              }}
              title="Couldn’t Load App"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            <View style={[styles.identity, stacked && styles.identityStacked]}>
              <View
                accessibilityLabel={spoken(app.name, hostOf(app.origin))}
                accessibilityRole="header"
                accessible
                style={[styles.identityMain, above && styles.identityMainStacked]}
              >
                <AppIcon iconUrl={app.iconUrl} name={app.name} size={ICON_SIZE} />
                <View style={[styles.identityCopy, above && styles.identityCopyStacked]}>
                  <Text variant="title3">{breakable(app.name)}</Text>
                  <Text color="secondaryLabel" variant="subheadline">
                    {breakable(hostOf(app.origin))}
                  </Text>
                </View>
              </View>
              <Button
                accessibilityHint="Opens the app, signed in with SHark"
                accessibilityLabel={`Open ${app.name}`}
                onPress={open}
                style={stacked ? styles.openStacked : null}
                title="Open"
                variant="prominent"
              />
            </View>

            <Section title="Details">
              {app.team ? <LabeledRow label="Team" value={app.team.name} /> : null}
              <LabeledRow label="Added By" value={app.addedBy ?? app.createdBy ?? "Unknown"} />
              {app.addedBy && app.createdBy && app.addedBy !== app.createdBy ? (
                <LabeledRow label="Via" value={app.createdBy} />
              ) : null}
              {app.projectName ? <LabeledRow label="Project" value={app.projectName} /> : null}
              <LabeledRow label="Added" value={formatDateTime(app.createdAt)} />
              <LabeledRow
                label="Last Opened"
                value={app.lastOpenedAt ? formatDateTime(app.lastOpenedAt) : "Never"}
              />
              <LabeledRow
                label="Sign-In"
                value={consented ? "Signed in with SHark" : "Asks before signing in"}
              />
            </Section>

            <Section
              footer={`SHark gives ${app.name} a private ID made just for this app. Name and email are shared only when they are on.`}
              title={`Shared with ${app.name}`}
            >
              <LabeledRow label="SHark ID" value="Always" />
              <SwitchRow
                onValueChange={(value) => void updateSharing({ shareName: value })}
                title="Name"
                value={app.shareName}
              />
              <SwitchRow
                onValueChange={(value) => void updateSharing({ shareEmail: value })}
                title="Email"
                value={app.shareEmail}
              />
            </Section>

            {canShare || canMoveBack || consented ? (
              <Section>
                {canShare ? (
                  <ActionRow
                    accessibilityHint="Choose a team to add this app to"
                    accessibilityState={{ busy: moving }}
                    disabled={moving}
                    onPress={chooseTeam}
                    ref={shareRow}
                    title={moving ? "Sharing…" : "Share with a Team…"}
                  />
                ) : null}
                {canMoveBack && app.team ? (
                  <ActionRow
                    accessibilityHint={`Removes it from ${app.team.name} and keeps it for you`}
                    accessibilityState={{ busy: moving }}
                    disabled={moving}
                    onPress={() => moveTo(null)}
                    title={moving ? "Moving…" : "Move to Your Apps"}
                  />
                ) : null}
                {consented ? (
                  <ActionRow destructive onPress={stopSigningIn} title="Stop Signing In" />
                ) : null}
              </Section>
            ) : null}

            <Section>
              <ActionRow
                destructive
                onPress={remove}
                title={app.team ? `Remove from ${app.team.name}` : "Remove App"}
              />
            </Section>
          </>
        )}
      </List>
    </>
  );
}

const styles = StyleSheet.create({
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: metrics.rowAccessoryGap,
    marginTop: space.l,
    paddingHorizontal: metrics.rowPaddingHorizontal,
  },
  identityStacked: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  identityMain: {
    minWidth: 0,
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: metrics.rowAccessoryGap + space.xxs,
  },
  identityMainStacked: {
    flexDirection: "column",
    alignItems: "flex-start",
  },
  identityCopy: {
    minWidth: 0,
    flex: 1,
    gap: 2,
  },
  identityCopyStacked: {
    alignSelf: "stretch",
  },
  openStacked: {
    alignSelf: "flex-start",
  },
});
