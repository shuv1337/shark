import type { OncallPageDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Alert,
  AppState,
  type LayoutChangeEvent,
  Text as NativeText,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { AppIcon } from "../../src/components/app-icon";
import { PageStatusPill } from "../../src/components/teams/page-status";
import { ApiError, api } from "../../src/lib/api";
import {
  getDirectoryGeneration,
  publishDirectory,
  refreshDirectory,
  useDirectory,
} from "../../src/lib/app-directory";
import { useSession } from "../../src/lib/auth";
import { formatAgo, formatDateTime, spokenTime } from "../../src/lib/dates";
import { alertFailure, haptic } from "../../src/lib/haptics";
import { openTopLevelDestination } from "../../src/lib/inbox-body";
import { previewPages, previewViewer } from "../../src/lib/inbox-preview";
import { isPad } from "../../src/lib/layout";
import { backOr, leaveSheetThenPush } from "../../src/lib/navigation";
import { dismissNotificationsForPage } from "../../src/lib/notification-withdrawals";
import {
  classifyPageActionConflict,
  escalationLabel,
  onPageClaimed,
  pageStatusLabel,
  unbroken,
} from "../../src/lib/teams";
import { hostOf } from "../../src/lib/web-apps";
import { spoken } from "../../src/ui/a11y";
import { Button } from "../../src/ui/button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../src/ui/empty-state";
import { ActionRow, Cell, LabeledRow, List, Row, Section, useStackedRows } from "../../src/ui/list";
import { Text, useFontScale } from "../../src/ui/text";
import { metrics, paletteForScheme, space } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
/** "next in 4 min" and "12 min ago" move on while the page is open. */
const TICK_MS = 30_000;
const APP_ICON = 40;
/**
 * Invisible label copies matching UIKit's bottom toolbar labels (with and
 * without Bold Text) so we fold Resolve/Escalate into More before UIKit would
 * hide the prominent trailing action.
 */
const BAR_LABEL = { fontSize: 17, fontWeight: isPad ? "600" : "500" } as const;
const BAR_LABEL_BOLD = { fontSize: 17, fontWeight: "700" } as const;
const BAR_LABEL_MAX_SCALE = 1.25;
const BAR_METRICS = isPad
  ? { margins: 28, padding: 24, prominent: 2, gap: 20 }
  : { margins: 58, padding: 22, prominent: 1.5, gap: 22 };
type BarLabel = "Resolve" | "Escalate" | "Acknowledge" | "Acknowledged" | "More";
const BAR_LABELS: readonly BarLabel[] = [
  "Resolve",
  "Escalate",
  "Acknowledge",
  "Acknowledged",
  "More",
];
const OPEN_TOOLBAR = [
  { label: "Resolve" },
  { label: "Escalate" },
  { label: "Acknowledge", prominent: true },
] as const;
const ACKNOWLEDGED_TOOLBAR = [
  { label: "Resolve", prominent: true },
  { label: "Acknowledged" },
] as const;
const FOLDED_TOOLBAR = [{ label: "More" }, { label: "Acknowledge", prominent: true }] as const;
const EDGE_EFFECTS = {
  top: "soft",
  bottom: "hard",
  left: "automatic",
  right: "automatic",
} as const;

type Busy = "acknowledge" | "escalate" | "resolve" | null;
type LoadFailure = "missing" | "network" | "other";

/** Bold Text as last reported, so a sheet opened later knows it on its first render. */
let boldTextEnabled: boolean | null = null;

function useBoldText(): boolean | null {
  const [bold, setBold] = useState(boldTextEnabled);
  useEffect(() => {
    const update = (value: boolean) => {
      boldTextEnabled = value;
      setBold(value);
    };
    const subscription = AccessibilityInfo.addEventListener("boldTextChanged", update);
    void AccessibilityInfo.isBoldTextEnabled().then(update);
    return () => subscription.remove();
  }, []);
  return bold;
}

interface BarItem {
  label: BarLabel;
  prominent?: boolean;
}

/**
 * Decides whether toolbar items fit side by side in the sheet at the current
 * width, Dynamic Type size, and Bold Text setting. Until both are known,
 * nothing fits so the primary action is never folded by UIKit.
 */
function useToolbarRoom(): { fits: (items: readonly BarItem[]) => boolean; measure: ReactNode } {
  const bold = useBoldText();
  const fontScale = useFontScale();
  const key = `${fontScale}-${bold}`;
  const [available, setAvailable] = useState(0);
  const [measured, setMeasured] = useState<{
    key: string;
    widths: Partial<Record<BarLabel, number>>;
  }>({ key: "", widths: {} });
  const onLabelLayout = (label: BarLabel) => (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    setMeasured((current) =>
      current.key !== key
        ? { key, widths: { [label]: width } }
        : current.widths[label] === width
          ? current
          : { key, widths: { ...current.widths, [label]: width } },
    );
  };
  const fits = (items: readonly BarItem[]) => {
    if (available === 0 || measured.key !== key) return false;
    let needed = BAR_METRICS.margins + BAR_METRICS.gap * (items.length - 1);
    for (const item of items) {
      const width = measured.widths[item.label];
      if (width === undefined) return false;
      needed += width + BAR_METRICS.padding + (item.prominent ? BAR_METRICS.prominent : 0);
    }
    return needed <= available + 0.5;
  };
  const measure =
    bold === null ? null : (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onLayout={(event) => setAvailable(event.nativeEvent.layout.width)}
        pointerEvents="none"
        style={styles.barMeasure}
      >
        <View key={key} style={styles.barMeasureRow}>
          {BAR_LABELS.map((label) => (
            <NativeText
              dynamicTypeRamp="body"
              key={label}
              maxFontSizeMultiplier={BAR_LABEL_MAX_SCALE}
              numberOfLines={1}
              onLayout={onLabelLayout(label)}
              style={bold ? BAR_LABEL_BOLD : BAR_LABEL}
            >
              {label}
            </NativeText>
          ))}
        </View>
      </View>
    );
  return { fits, measure };
}

/**
 * A page sheet: status, what happened, app/link destination, details, and a
 * native bottom toolbar whose prominent item is the next step (Acknowledge
 * while open, Resolve once acknowledged). Every load and mutation drops stale
 * or cross-account results and dismisses delivered page notifications once
 * acknowledged or resolved.
 */
export default function PageSheet() {
  const { data: session, isPending } = useSession();
  const colorScheme = useColorScheme();
  const activePalette = paletteForScheme(colorScheme);
  const stacked = useStackedRows();
  const toolbar = useToolbarRoom();
  const [bottomInset, setBottomInset] = useState(0);
  const directory = useDirectory();
  const params = useLocalSearchParams<{ id: string; intent?: string }>();
  const id = String(params.id);
  const [page, setPage] = useState<OncallPageDto | null>(null);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [now, setNow] = useState(() => Date.now());
  const intentHandled = useRef(false);
  const directoryRef = useRef(directory);
  const viewerId = simulatorPreview ? previewViewer.userId : session?.user.id;
  const viewerRef = useRef(viewerId);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const currentIdRef = useRef(id);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (currentIdRef.current !== id) {
      currentIdRef.current = id;
      loadSeq.current += 1;
      intentHandled.current = false;
      setPage(null);
      setFailure(null);
      setBusy(null);
    }
  }, [id]);

  useEffect(() => {
    directoryRef.current = directory;
  }, [directory]);

  useEffect(() => {
    viewerRef.current = viewerId;
  }, [viewerId]);

  const load = useCallback(async (): Promise<OncallPageDto | null> => {
    const seq = ++loadSeq.current;
    const generation = getDirectoryGeneration();
    const targetId = id;
    const isCurrent = () =>
      mounted.current &&
      seq === loadSeq.current &&
      generation === getDirectoryGeneration() &&
      currentIdRef.current === targetId;

    if (simulatorPreview) {
      const preview = previewPages.find((item) => item.id === targetId) ?? previewPages[0] ?? null;
      if (!isCurrent()) return null;
      setPage((current) => (current?.id === targetId ? current : preview));
      setFailure(preview ? null : "missing");
      return preview;
    }
    try {
      const result = await api.getPage(targetId);
      if (!isCurrent()) return null;
      setPage(result.page);
      setFailure(null);
      // Keep the Teams badge, pages accessory, and Open Pages aligned.
      const known = directoryRef.current?.oncall?.pages.find((item) => item.id === targetId);
      if (known ? known.status !== result.page.status : result.page.status !== "resolved") {
        void refreshDirectory().catch(() => {});
      }
      return result.page;
    } catch (cause) {
      if (!isCurrent()) return null;
      setFailure(
        cause instanceof ApiError && cause.status === 404
          ? "missing"
          : isNetworkError(cause)
            ? "network"
            : "other",
      );
      return null;
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Back in the app: show what happened meanwhile, on another device too.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void load();
    });
    return () => subscription.remove();
  }, [load]);

  // Someone else claimed it: show who, without waiting for a pull to refresh.
  useEffect(
    () =>
      onPageClaimed((pageId) => {
        if (pageId === id) void load();
      }),
    [id, load],
  );

  const triggered = page?.status === "triggered";
  const nextEscalationAt = triggered ? page?.nextEscalationAt : null;

  // While it rings, the escalation countdown and the age keep moving.
  useEffect(() => {
    if (!triggered) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [triggered]);

  // When the next escalation is due, fetch the page once to show who it reached.
  useEffect(() => {
    if (!nextEscalationAt) return;
    const delay = Math.max(0, Date.parse(nextEscalationAt) - Date.now()) + 3000;
    const timer = setTimeout(() => void load(), delay);
    return () => clearTimeout(timer);
  }, [load, nextEscalationAt]);

  /**
   * Shows a changed page here and in the app directory at once (Teams badge,
   * pages accessory, Open Pages), dismisses delivered page notifications once
   * handled, then reloads the directory from the server.
   */
  const apply = useCallback((next: OncallPageDto, generation: number) => {
    if (
      !mounted.current ||
      generation !== getDirectoryGeneration() ||
      currentIdRef.current !== next.id
    ) {
      return;
    }
    setPage(next);
    setNow(Date.now());
    if (next.status !== "triggered") void dismissNotificationsForPage(next.id).catch(() => {});
    const snapshot = directoryRef.current;
    if (snapshot?.oncall) {
      publishDirectory(
        {
          ...snapshot,
          oncall: {
            ...snapshot.oncall,
            pages: snapshot.oncall.pages.map((item) => (item.id === next.id ? next : item)),
          },
        },
        generation,
      );
    }
    void refreshDirectory().catch(() => {});
  }, []);

  /**
   * Handles a 409 conflict by reloading the latest page state. If the page is
   * still triggered (e.g. everyone in the group was already paged or delivery
   * is still in flight), returns false so the caller surfaces the real error.
   */
  const handleConflict = useCallback(
    async (generation: number, targetId: string): Promise<boolean> => {
      const latest = await load();
      if (
        !mounted.current ||
        generation !== getDirectoryGeneration() ||
        currentIdRef.current !== targetId
      ) {
        return true;
      }
      if (latest) apply(latest, generation);
      const outcome = classifyPageActionConflict(latest, viewerRef.current);
      if (outcome.kind === "still_triggered") return false;
      if (outcome.kind === "handled_by_self") return true;
      haptic.warning();
      if (outcome.kind === "resolved") {
        Alert.alert(
          outcome.who ? `Already Resolved by ${outcome.who}` : "Already Resolved",
          "This page is closed for everyone.",
        );
        return true;
      }
      Alert.alert(
        outcome.who ? `Already Acknowledged by ${outcome.who}` : "Already Acknowledged",
        "Someone else is on it. You can still resolve it from here.",
      );
      return true;
    },
    [apply, load],
  );

  const acknowledge = async () => {
    if (!page || busy) return;
    const targetPage = page;
    const generation = getDirectoryGeneration();
    const isCurrent = () =>
      mounted.current &&
      generation === getDirectoryGeneration() &&
      currentIdRef.current === targetPage.id;

    setBusy("acknowledge");
    try {
      const next = simulatorPreview
        ? {
            ...targetPage,
            status: "acknowledged" as const,
            acknowledgedBy: { ...previewViewer, image: null },
            acknowledgedAt: new Date().toISOString(),
            nextEscalationAt: null,
          }
        : (await api.acknowledgePage(targetPage.id)).page;
      if (!isCurrent()) return;
      haptic.success();
      apply(next, generation);
    } catch (cause) {
      if (!isCurrent()) return;
      if (cause instanceof ApiError && cause.status === 409) {
        const handled = await handleConflict(generation, targetPage.id);
        if (!handled && isCurrent()) alertFailure("Couldn’t Acknowledge", cause);
      } else {
        alertFailure("Couldn’t Acknowledge", cause);
      }
    } finally {
      if (mounted.current && currentIdRef.current === targetPage.id) setBusy(null);
    }
  };

  const escalate = useCallback(
    (current: OncallPageDto) => {
      Alert.alert(
        "Escalate This Page?",
        "SHark notifies the next step in the escalation policy right away.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Escalate",
            onPress: () => {
              const generation = getDirectoryGeneration();
              const isCurrent = () =>
                mounted.current &&
                generation === getDirectoryGeneration() &&
                currentIdRef.current === current.id;
              setBusy("escalate");
              void (async () => {
                try {
                  const next = simulatorPreview
                    ? { ...current, escalationStep: current.escalationStep + 1 }
                    : (await api.escalatePage(current.id)).page;
                  if (!isCurrent()) return;
                  haptic.success();
                  apply(next, generation);
                } catch (cause) {
                  if (!isCurrent()) return;
                  if (cause instanceof ApiError && cause.status === 409) {
                    const handled = await handleConflict(generation, current.id);
                    if (!handled && isCurrent()) alertFailure("Couldn’t Escalate", cause);
                  } else {
                    alertFailure("Couldn’t Escalate", cause);
                  }
                } finally {
                  if (mounted.current && currentIdRef.current === current.id) setBusy(null);
                }
              })();
            },
          },
        ],
      );
    },
    [apply, handleConflict],
  );

  // The Escalate notification action lands here and asks once.
  useEffect(() => {
    if (params.intent !== "escalate" || intentHandled.current || !page) return;
    intentHandled.current = true;
    if (page.status === "triggered") escalate(page);
  }, [escalate, page, params.intent]);

  const resolve = () => {
    if (!page || busy) return;
    const targetPage = page;
    Alert.prompt(
      "Resolve Page",
      "Add an optional note for the team.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Resolve",
          onPress: (note?: string) => {
            const generation = getDirectoryGeneration();
            const isCurrent = () =>
              mounted.current &&
              generation === getDirectoryGeneration() &&
              currentIdRef.current === targetPage.id;
            setBusy("resolve");
            void (async () => {
              try {
                const next = simulatorPreview
                  ? {
                      ...targetPage,
                      status: "resolved" as const,
                      resolvedBy: { ...previewViewer, image: null },
                      resolvedAt: new Date().toISOString(),
                      nextEscalationAt: null,
                    }
                  : (await api.resolvePage(targetPage.id, note?.trim() || undefined)).page;
                if (!isCurrent()) return;
                haptic.success();
                apply(next, generation);
              } catch (cause) {
                if (!isCurrent()) return;
                if (cause instanceof ApiError && cause.status === 409) {
                  const handled = await handleConflict(generation, targetPage.id);
                  if (!handled && isCurrent()) alertFailure("Couldn’t Resolve", cause);
                } else {
                  alertFailure("Couldn’t Resolve", cause);
                }
              } finally {
                if (mounted.current && currentIdRef.current === targetPage.id) setBusy(null);
              }
            })();
          },
        },
      ],
      "plain-text",
    );
  };

  if (!isPending && !session && !simulatorPreview) return <Redirect href="/" />;

  const resolved = page?.status === "resolved";
  const foldToolbar = triggered && !toolbar.fits(OPEN_TOOLBAR);
  const labelFold = foldToolbar && toolbar.fits(FOLDED_TOOLBAR);
  const showAcknowledged = triggered || toolbar.fits(ACKNOWLEDGED_TOOLBAR);

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Screen options={{ title: page?.groupName ?? "", scrollEdgeEffects: EDGE_EFFECTS }} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          accessibilityLabel="Close"
          icon="xmark"
          onPress={() => backOr("/teams")}
        />
      </Stack.Toolbar>
      <List reading style={page && !resolved ? { marginBottom: bottomInset } : undefined}>
        {!page ? (
          failure === "missing" ? (
            <EmptyState
              message="It was deleted or you’re no longer on its team."
              symbol="bell.slash"
              title="Page Unavailable"
            />
          ) : failure ? (
            <ErrorState
              network={failure === "network"}
              onRetry={() => {
                setFailure(null);
                void load();
              }}
              title="Couldn’t Load Page"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            <View style={styles.hero}>
              <View
                accessibilityLabel={spoken(
                  pageStatusLabel(page),
                  page.groupName,
                  spokenTime(formatAgo(page.createdAt, now)),
                )}
                accessible
                style={[styles.statusLine, stacked && styles.statusLineStacked]}
              >
                <PageStatusPill status={page.status} />
                <Text color="secondaryLabel" style={styles.flex} tabular variant="subheadline">
                  {formatAgo(page.createdAt, now)}
                </Text>
              </View>
              <Text accessibilityRole="header" selectable variant="title2">
                {page.title}
              </Text>
              {page.body ? (
                <Text selectable variant="body">
                  {page.body}
                </Text>
              ) : null}
            </View>

            {page.app ? (
              <Section>
                <Cell
                  minHeight={APP_ICON + 2 * space.s}
                  separatorInset={metrics.rowPaddingHorizontal + APP_ICON + metrics.rowAccessoryGap}
                  style={stacked ? styles.appRowStacked : null}
                >
                  <View
                    accessibilityLabel={spoken(page.app.name, hostOf(page.url ?? page.app.origin))}
                    accessible
                    style={styles.appIdentity}
                  >
                    <AppIcon iconUrl={page.app.iconUrl} name={page.app.name} size={APP_ICON} />
                    <View style={styles.flex}>
                      <Text variant="body" weight="600">
                        {page.app.name}
                      </Text>
                      <Text
                        color="secondaryLabel"
                        numberOfLines={stacked ? undefined : 1}
                        variant="footnote"
                      >
                        {hostOf(page.url ?? page.app.origin)}
                      </Text>
                    </View>
                  </View>
                  <Button
                    accessibilityHint={`Opens ${page.app.name} signed in with SHark`}
                    onPress={() => {
                      if (!page.app) return;
                      leaveSheetThenPush({
                        pathname: "/web/[id]",
                        params: { id: page.app.id, ...(page.url ? { url: page.url } : {}) },
                      });
                    }}
                    title="Open"
                    variant="bordered"
                  />
                </Cell>
              </Section>
            ) : page.url ? (
              <Section>
                <ActionRow
                  accessibilityHint="Opens the link from this page"
                  onPress={() => {
                    if (page.url) void openTopLevelDestination(page.url);
                  }}
                  symbol="arrow.up.right.square"
                  title="Open Link"
                />
              </Section>
            ) : null}

            {resolved ? (
              <Section>
                <Row
                  subtitle={page.resolvedAt ? formatDateTime(page.resolvedAt, now) : undefined}
                  symbol="checkmark.circle.fill"
                  symbolColor="accent"
                  title={escalationLabel(page, now)}
                />
              </Section>
            ) : null}

            <Section title="Details">
              <LabeledRow label="Group" value={page.groupName} />
              <LabeledRow label="From" selectable value={page.source} />
              <LabeledRow label="Raised" value={formatDateTime(page.createdAt, now)} />
              {page.repeatCount > 0 ? (
                <LabeledRow label="Repeats" value={`Fired ${page.repeatCount + 1} times`} />
              ) : null}
              <LabeledRow
                label="Notified"
                value={
                  page.notified.length > 0
                    ? page.notified.map((person) => unbroken(person.name)).join(", ")
                    : "Nobody yet"
                }
              />
              {page.undelivered && page.undelivered.length > 0 ? (
                <LabeledRow
                  label="Not Reached"
                  value={page.undelivered.map((person) => unbroken(person.name)).join(", ")}
                />
              ) : null}
              <LabeledRow label="Status" value={escalationLabel(page, now)} />
            </Section>
          </>
        )}
      </List>
      {/* Keep a single sibling beside the scroll view for iOS pageSheet constraints. */}
      <SafeAreaProvider pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        {toolbar.measure}
        <BottomInset onChange={setBottomInset} />
        {page && !resolved ? (
          <Stack.Toolbar placement="bottom">
            {triggered && foldToolbar ? (
              <Stack.Toolbar.Menu
                accessibilityLabel="More Actions"
                icon={labelFold ? undefined : "ellipsis"}
              >
                {labelFold ? <Stack.Toolbar.Label>More</Stack.Toolbar.Label> : null}
                <Stack.Toolbar.MenuAction disabled={busy !== null} onPress={resolve}>
                  Resolve…
                </Stack.Toolbar.MenuAction>
                <Stack.Toolbar.MenuAction disabled={busy !== null} onPress={() => escalate(page)}>
                  Escalate
                </Stack.Toolbar.MenuAction>
              </Stack.Toolbar.Menu>
            ) : (
              <Stack.Toolbar.Button
                accessibilityHint="Closes the page for everyone"
                disabled={busy !== null}
                onPress={resolve}
                tintColor={triggered ? undefined : activePalette.accent}
                variant={triggered ? "plain" : "prominent"}
              >
                Resolve
              </Stack.Toolbar.Button>
            )}
            <Stack.Toolbar.Button
              accessibilityHint="Notifies the next responder now"
              disabled={busy !== null}
              hidden={!triggered || foldToolbar}
              onPress={() => escalate(page)}
            >
              Escalate
            </Stack.Toolbar.Button>
            <Stack.Toolbar.Spacer />
            <Stack.Toolbar.Button
              accessibilityHint={
                triggered ? "Tells the team you’re on it and stops escalation" : undefined
              }
              disabled={!triggered || busy !== null}
              hidden={!showAcknowledged}
              onPress={() => void acknowledge()}
              tintColor={triggered ? activePalette.accent : undefined}
              variant={triggered ? "prominent" : "plain"}
            >
              {triggered ? "Acknowledge" : "Acknowledged"}
            </Stack.Toolbar.Button>
          </Stack.Toolbar>
        ) : null}
      </SafeAreaProvider>
    </>
  );
}

/**
 * The sheet's bottom safe area, which includes its toolbar: a provider
 * inside the sheet reports the insets of its own view, not the window's.
 */
function BottomInset({ onChange }: { onChange: (bottom: number) => void }) {
  const { bottom } = useSafeAreaInsets();
  useEffect(() => onChange(bottom), [bottom, onChange]);
  return null;
}

const styles = StyleSheet.create({
  barMeasure: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 0,
    overflow: "hidden",
    opacity: 0,
  },
  barMeasureRow: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 4096,
    flexDirection: "row",
    alignItems: "flex-start",
  },
  hero: {
    gap: space.xs,
    marginTop: space.s,
    paddingHorizontal: metrics.rowPaddingHorizontal,
  },
  statusLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    marginBottom: space.xxs,
  },
  statusLineStacked: {
    flexDirection: "column",
    alignItems: "flex-start",
  },
  flex: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
  },
  appIdentity: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: metrics.rowAccessoryGap,
  },
  appRowStacked: {
    flexDirection: "column",
    alignItems: "flex-start",
  },
});
