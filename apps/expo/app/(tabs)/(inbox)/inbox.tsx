import type {
  InboxInteractionDto,
  InboxLiveActivityDto,
  InboxProjectSummaryDto,
} from "@hark/contracts";
import * as Notifications from "expo-notifications";
import {
  type NativeStackNavigationProp,
  Stack,
  useFocusEffect,
  useNavigation,
  useRouter,
} from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { ANSWER_LABELS, projectNameFor } from "../../../src/components/inbox/format";
import { LiveActivityRow } from "../../../src/components/inbox/live-activity-row";
import { ProjectRow } from "../../../src/components/inbox/project-row";
import { type RequestAction, RequestRow } from "../../../src/components/inbox/request-row";
import { ApiError, api } from "../../../src/lib/api";
import { getDirectoryGeneration, publishInboxCounts } from "../../../src/lib/app-directory";
import { API_URL, useSession } from "../../../src/lib/auth";
import { alertFailure, haptic } from "../../../src/lib/haptics";
import { openExternalLink } from "../../../src/lib/inbox-body";
import {
  answerFailure,
  clearSettledRequests,
  currentHandledIds,
  currentSettledRequests,
  getInboxCacheGeneration,
  markInteractionHandled,
  markInteractionQueued,
  onQueuedAnswerFailure,
  outcomesOf,
  type RequestOutcome,
  rememberInteraction,
  type SettledRequest,
  sendAnswer,
  settleRequests,
  showQueuedAnswers,
  useHandledInteractionIds,
  useSettledRequests,
} from "../../../src/lib/inbox-cache";
import { inboxProjection, readUnreadOnly, saveUnreadOnly } from "../../../src/lib/inbox-filter";
import {
  isSimulatorPreview,
  previewActive,
  previewPending,
  previewProjects,
  previewViewer,
} from "../../../src/lib/inbox-preview";
import {
  createFocusRefreshPolicy,
  createRefreshSequence,
  runGenerationAwareRefresh,
} from "../../../src/lib/inbox-refresh";
import { onInteractionActionState, QueueFullError } from "../../../src/lib/interactions";
import { createMarkAllNotificationsRead } from "../../../src/lib/mark-all-notifications-read";
import { TabRootToolbar } from "../../../src/ui/account-button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../../src/ui/empty-state";
import { FilterLine, List, Row, Section } from "../../../src/ui/list";
import { animateListChange } from "../../../src/ui/motion";

/** The Inbox polls while it is mounted (the tabs keep it mounted). */
const POLL_MS = 15_000;
/** Relative times ("4 min ago", "13 min left") move on once a minute. */
const TICK_MS = 60_000;
/** Where a first-run Inbox points: how to send the first webhook or request. */
const DOCS_URL = `${API_URL.replace(/\/$/, "")}/docs`;
/**
 * A request that arrives while the Inbox is on screen ignores taps on its
 * answers until it has faded in and been on screen long enough to be seen.
 */
const ARRIVAL_GUARD_MS = 1_000;

interface Summary {
  generation: number;
  supportsProjects: boolean;
  totalUnread: number;
  pending: InboxInteractionDto[];
  active: InboxLiveActivityDto[];
  /** Empty on servers without the project inbox (legacy layout). */
  projects: InboxProjectSummaryDto[];
}

type LoadFailure = "network" | "other";

/** A Needs You row: an open request, or one that stopped waiting while on screen. */
interface RequestEntry {
  item: InboxInteractionDto;
  outcome: RequestOutcome | null;
}

/** Open requests plus the settled ones, each once, newest first (the order at rest). */
function requestEntries(
  pending: readonly InboxInteractionDto[],
  settled: ReadonlyMap<string, SettledRequest>,
  handled: ReadonlySet<string>,
): RequestEntry[] {
  return [
    ...pending
      .filter((item) => !handled.has(item.id) && !settled.has(item.id))
      .map((item) => ({ item, outcome: null })),
    ...[...settled.values()].map(({ interaction, outcome }) => ({ item: interaction, outcome })),
  ].sort((a, b) => Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt));
}

/**
 * Inbox, the first tab: what needs you (requests that expire), what is running
 * (Live Activities), and what arrived (projects), plus History and All
 * Activity. `List` is the first child so the large title, scroll-edge glass
 * and tab-bar minimize work.
 */
export default function InboxScreen() {
  const { data: session } = useSession();
  const userId = session?.user.id ?? (isSimulatorPreview ? previewViewer.userId : null);
  const router = useRouter();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const ready = Boolean(userId);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loadFailure, setLoadFailure] = useState<LoadFailure | null>(null);
  // SignedInTabs remounts on account changes. Read the preference before the first list.
  const [filterUnread, setFilterUnread] = useState(() => readUnreadOnly(userId));
  const [markingAll, setMarkingAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sendingIds, setSendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [notSavedIds, setNotSavedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const handled = useHandledInteractionIds();
  const settled = useSettledRequests();
  const [order, setOrder] = useState<readonly string[] | null>(null);
  const shown = useRef<{ summary: Summary | null; order: readonly string[] | null }>({
    summary: null,
    order: null,
  });
  const covered = useRef(false);
  const restNext = useRef(false);
  const pulling = useRef(false);
  const arrivedAt = useRef(new Map<string, number>());
  const arrivedJustNow = useCallback((id: string) => {
    const arrived = arrivedAt.current.get(id);
    return arrived !== undefined && Date.now() - arrived < ARRIVAL_GUARD_MS;
  }, []);
  const restOrder = useCallback(() => {
    arrivedAt.current.clear();
    clearSettledRequests();
    shown.current = { ...shown.current, order: null };
    setOrder(null);
  }, []);
  const summaryJson = useRef("");
  const sending = useRef(new Set<string>());
  const projectInboxSupported = useRef(true);
  const refreshSequence = useRef(createRefreshSequence()).current;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const directoryGeneration = getDirectoryGeneration();
    const isActive = () => mounted.current && directoryGeneration === getDirectoryGeneration();
    await runGenerationAwareRefresh<Summary | null>({
      sequence: refreshSequence,
      getGeneration: getInboxCacheGeneration,
      isActive,
      fetch: async (cacheGeneration) => {
        if (isSimulatorPreview) {
          return {
            generation: cacheGeneration,
            supportsProjects: true,
            totalUnread: previewProjects.totalUnread,
            pending: previewPending,
            active: previewActive,
            projects: previewProjects.projects,
          };
        }
        const [interactionResult, activityResult, projectResult] = await Promise.all([
          api.listPendingInteractions(),
          api.listActiveActivities(),
          projectInboxSupported.current
            ? api.listInboxProjects().catch((error: unknown) => {
                if (error instanceof ApiError && error.status === 404) {
                  projectInboxSupported.current = false;
                  return null;
                }
                throw error;
              })
            : Promise.resolve(null),
        ]);
        if (!isActive() || cacheGeneration !== getInboxCacheGeneration()) return null;
        await showQueuedAnswers(interactionResult.interactions, cacheGeneration);
        return {
          generation: cacheGeneration,
          supportsProjects: !!projectResult,
          totalUnread: projectResult?.totalUnread ?? 0,
          pending: interactionResult.interactions,
          active: activityResult.activities,
          projects: projectResult?.projects ?? [],
        };
      },
      apply: async (next, cacheGeneration, checkStatus) => {
        if (!next || !isActive() || checkStatus() !== "apply") return false;
        publishInboxCounts(
          { unread: next.totalUnread, waiting: next.pending.length },
          directoryGeneration,
        );
        setLoadFailure(null);
        const visible = !covered.current && AppState.currentState === "active";
        const atRest = pulling.current || restNext.current;
        if (visible) restNext.current = false;
        const json = JSON.stringify(next);
        if (json === summaryJson.current) return true;
        const before = shown.current;
        if (visible && atRest) {
          animateListChange();
          restOrder();
        } else if (before.summary && visible) {
          const open = new Set(next.pending.map((item) => item.id));
          const vanished = before.summary.pending.filter(
            (item) =>
              !open.has(item.id) &&
              !currentHandledIds().has(item.id) &&
              !currentSettledRequests().has(item.id),
          );
          const outcomes = vanished.length > 0 ? await outcomesOf(vanished, Date.now()) : [];
          if (!isActive() || checkStatus() !== "apply") return false;
          const current = shown.current;
          const known = new Set(current.summary?.pending.map((item) => item.id));
          const arrivals = next.pending
            .filter((item) => !known.has(item.id) && !currentHandledIds().has(item.id))
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
          if (arrivals.length > 0) {
            const base =
              current.order ??
              requestEntries(
                current.summary?.pending ?? [],
                currentSettledRequests(),
                currentHandledIds(),
              ).map((entry) => entry.item.id);
            const arrived = Date.now();
            for (const item of arrivals) arrivedAt.current.set(item.id, arrived);
            const placed = new Set(base);
            const nextOrder = [
              ...base,
              ...arrivals.filter((item) => !placed.has(item.id)).map((item) => item.id),
            ];
            shown.current = { ...shown.current, order: nextOrder };
            animateListChange();
            setOrder(nextOrder);
          }
          settleRequests(outcomes, cacheGeneration);
        }
        summaryJson.current = json;
        shown.current = { ...shown.current, summary: next };
        setSummary(next);
        return true;
      },
    });
  }, [refreshSequence, restOrder]);

  const load = useCallback(() => {
    const generation = getInboxCacheGeneration();
    void refresh().catch((error: unknown) => {
      if (generation !== getInboxCacheGeneration()) return;
      setLoadFailure(isNetworkError(error) ? "network" : "other");
    });
  }, [refresh]);

  useEffect(() => {
    if (!ready) return;
    load();
    const timer = setInterval(load, POLL_MS);
    const received = Notifications.addNotificationReceivedListener(load);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") load();
      else if (state === "background") {
        restOrder();
        restNext.current = true;
      }
    });
    return () => {
      clearInterval(timer);
      received.remove();
      appState.remove();
    };
  }, [load, ready, restOrder]);

  useEffect(() => {
    const unsubscribeEnd = navigation.addListener("transitionEnd", (event) => {
      if (!event.data.closing) return;
      covered.current = true;
      restNext.current = true;
      restOrder();
    });
    const unsubscribeFocus = navigation.addListener("focus", () => {
      covered.current = false;
    });
    return () => {
      unsubscribeEnd();
      unsubscribeFocus();
      clearSettledRequests();
    };
  }, [navigation, restOrder]);

  // Reflect real persistence/failure outcomes from live notification actions:
  // never mark "Answer sent" until the queue actually delivers; if persisting
  // fails (e.g. QueueFullError or storage error), keep buttons intact and mark
  // the row "Not saved" (distinct from "Will send"). Root tap-gate handles the
  // foreground alert for `QueueFullError` so we do not double-alert here.
  useEffect(() => {
    const unsubscribeActions = onInteractionActionState((event) => {
      if (covered.current || AppState.currentState !== "active") return;
      const item = shown.current.summary?.pending.find((entry) => entry.id === event.interactionId);
      if (!item) return;
      if (event.kind === "queued") {
        setNotSavedIds((prev) => {
          if (!prev.has(event.interactionId)) return prev;
          const next = new Set(prev);
          next.delete(event.interactionId);
          return next;
        });
        markInteractionQueued(item, event.input.action, "slow", {
          responseText: event.input.action === "reply" ? event.input.response : undefined,
        });
      } else {
        setNotSavedIds((prev) => new Set([...prev, event.interactionId]));
        if (!(event.error instanceof QueueFullError)) {
          alertFailure("Couldn’t Send Response", answerFailure(event.error));
        }
      }
    });
    const unsubscribeFailures = onQueuedAnswerFailure((error) => {
      if (covered.current || AppState.currentState !== "active") return;
      alertFailure("Couldn’t Send Response", answerFailure(error));
      load();
    });
    return () => {
      unsubscribeActions();
      unsubscribeFailures();
    };
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const focusRefreshPolicy = useRef(createFocusRefreshPolicy()).current;
  const loadRef = useRef(load);
  const readyRef = useRef(ready);
  useEffect(() => {
    loadRef.current = load;
    readyRef.current = ready;
  }, [ready, load]);
  useFocusEffect(
    useCallback(() => {
      if (focusRefreshPolicy.onFocus(readyRef.current)) {
        loadRef.current();
      }
      return () => focusRefreshPolicy.onBlur();
    }, [focusRefreshPolicy]),
  );

  const tidyAfterRefresh = useRef(false);
  useEffect(() => {
    if (refreshing || !tidyAfterRefresh.current) return;
    tidyAfterRefresh.current = false;
    if (currentSettledRequests().size === 0 && shown.current.order === null) return;
    animateListChange();
    restOrder();
  }, [refreshing, restOrder]);

  const onRefresh = useCallback(() => {
    const generation = getInboxCacheGeneration();
    void (async () => {
      setRefreshing(true);
      pulling.current = true;
      setNotSavedIds(new Set());
      try {
        await refresh();
      } catch (error) {
        if (generation === getInboxCacheGeneration()) {
          setLoadFailure(isNetworkError(error) ? "network" : "other");
        }
      } finally {
        pulling.current = false;
        tidyAfterRefresh.current = true;
        setRefreshing(false);
      }
    })();
  }, [refresh]);

  const respond = useCallback(
    (item: InboxInteractionDto, action: RequestAction) => {
      if (sending.current.has(item.id) || arrivedJustNow(item.id)) return;
      const generation = getInboxCacheGeneration();
      sending.current.add(item.id);
      setSendingIds(new Set(sending.current));
      setNotSavedIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      void (async () => {
        try {
          const sent = isSimulatorPreview ? "sent" : await sendAnswer(item, { action });
          if (generation !== getInboxCacheGeneration()) return;
          if (sent === "sent") {
            haptic.success();
            markInteractionHandled(item, action, generation);
            AccessibilityInfo.announceForAccessibility(ANSWER_LABELS[action]);
          } else if (sent === "offline" || sent === "slow") {
            haptic.warning();
            markInteractionQueued(item, action, sent, { expectedGeneration: generation });
            AccessibilityInfo.announceForAccessibility(
              `${ANSWER_LABELS[action]}, ${sent === "offline" ? "will send when you’re back online" : "will send when the connection responds"}`,
            );
          } else {
            const [settledHere] = await outcomesOf([item], Date.now());
            if (generation !== getInboxCacheGeneration()) return;
            haptic.warning();
            if (settledHere) {
              settleRequests([settledHere], generation);
              const { outcome } = settledHere;
              AccessibilityInfo.announceForAccessibility(
                outcome.kind === "answeredElsewhere"
                  ? `${outcome.result}, answered on another device`
                  : outcome.kind === "expired"
                    ? "Expired"
                    : "No longer waiting",
              );
            }
          }
          load();
        } catch (error) {
          if (generation !== getInboxCacheGeneration()) return;
          setNotSavedIds((prev) => new Set([...prev, item.id]));
          alertFailure("Couldn’t Send Response", answerFailure(error));
          load();
        } finally {
          sending.current.delete(item.id);
          setSendingIds(new Set(sending.current));
        }
      })();
    },
    [arrivedJustNow, load],
  );

  const reply = useCallback(
    (item: InboxInteractionDto, projectName: string | null) => {
      if (arrivedJustNow(item.id)) return;
      rememberInteraction(item, projectName);
      router.push({ pathname: "/reply/[id]", params: { id: item.id } });
    },
    [arrivedJustNow, router],
  );

  const markAllRead = useMemo(
    () =>
      createMarkAllNotificationsRead({
        userId,
        generation: summary?.generation,
        mounted: () => mounted.current,
        isFocused: () => navigation.isFocused(),
        setBusy: setMarkingAll,
        refresh,
      }),
    [userId, summary?.generation, navigation, refresh],
  );
  const canMarkAll = !isSimulatorPreview && !!userId && (summary?.totalUnread ?? 0) > 0;
  const projects = summary?.projects ?? [];
  const active = summary?.active ?? [];
  const requests = useMemo(() => {
    const entries = requestEntries(summary?.pending ?? [], settled, handled);
    if (!order) return entries;
    const byId = new Map(entries.map((entry) => [entry.item.id, entry]));
    const pinned = new Set(order);
    return [
      ...[...pinned].flatMap((id) => byId.get(id) ?? []),
      ...entries.filter((entry) => !pinned.has(entry.item.id)),
    ];
  }, [handled, order, settled, summary]);
  const waiting = requests.filter((request) => request.outcome === null).length;
  const needsYouDetail =
    waiting === requests.length
      ? String(waiting)
      : waiting > 0
        ? `${waiting} waiting`
        : "None waiting";
  const canFilter = !!summary?.supportsProjects;
  const unreadOnly = canFilter && filterUnread;
  const chooseFilter = (value: boolean) => {
    setFilterUnread(value);
    saveUnreadOnly(userId, value);
    AccessibilityInfo.announceForAccessibility(value ? "Unread projects" : "All projects");
  };
  const { visible, inboxZero, retry } = inboxProjection(projects, unreadOnly, {
    pending: summary?.pending.length ?? 0,
    waiting: waiting > 0 || requests.some(({ outcome }) => outcome?.kind === "queued"),
    failed: !!loadFailure,
  });
  const empty =
    !unreadOnly && requests.length === 0 && active.length === 0 && projects.length === 0;

  return (
    <>
      <TabRootToolbar>
        <Stack.Toolbar.Button
          accessibilityHint={
            unreadOnly ? "Shows all projects" : "Shows projects with unread notifications"
          }
          accessibilityLabel="Unread Only"
          hidden={!canFilter}
          icon={
            unreadOnly
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease.circle"
          }
          onPress={() => chooseFilter(!unreadOnly)}
          selected={unreadOnly}
        />
        <Stack.Toolbar.Menu accessibilityLabel="More" hidden={!canMarkAll} icon="ellipsis">
          <Stack.Toolbar.MenuAction
            disabled={!canMarkAll || markingAll}
            icon="envelope.open"
            onPress={() => {
              if (canMarkAll) void markAllRead();
            }}
          >
            Mark All as Read
          </Stack.Toolbar.MenuAction>
        </Stack.Toolbar.Menu>
      </TabRootToolbar>
      <List onRefresh={summary || loadFailure ? onRefresh : undefined} refreshing={refreshing}>
        {summary === null ? (
          loadFailure ? (
            <ErrorState
              network={loadFailure === "network"}
              onRetry={() => {
                setLoadFailure(null);
                load();
              }}
              title="Couldn’t Load Inbox"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            {unreadOnly && !inboxZero ? (
              <FilterLine label="Unread" margin={0} onShowAll={() => chooseFilter(false)} />
            ) : null}
            {requests.length > 0 && !inboxZero ? (
              <Section detail={needsYouDetail} prominent title="Needs You">
                {requests.map(({ item, outcome }) => (
                  <RequestRow
                    busy={sendingIds.has(item.id)}
                    item={item}
                    key={item.id}
                    notSaved={notSavedIds.has(item.id)}
                    now={now}
                    outcome={outcome}
                    onReply={reply}
                    onRespond={respond}
                    projectName={projectNameFor(item, projects)}
                    sending={sendingIds.has(item.id)}
                  />
                ))}
              </Section>
            ) : null}
            {retry && refreshing ? (
              <LoadingState />
            ) : retry ? (
              <ErrorState
                network={loadFailure === "network"}
                title="Couldn’t Refresh Inbox"
                onRetry={onRefresh}
              />
            ) : inboxZero ? (
              <EmptyState
                actionTitle="Show All"
                message="No unread notifications or pending requests."
                onAction={() => chooseFilter(false)}
                symbol="checkmark.circle"
                title="Inbox Zero"
              />
            ) : null}
            {active.length > 0 ? (
              <Section prominent title="In Progress">
                {active.map((item) => (
                  <LiveActivityRow item={item} key={item.id} />
                ))}
              </Section>
            ) : null}
            {visible.length > 0 ? (
              <Section prominent title="Projects">
                {visible.map((item) => (
                  <ProjectRow item={item} key={item.projectId ?? "unfiled"} now={now} />
                ))}
              </Section>
            ) : null}
            {empty ? (
              <EmptyState
                actionTitle="How to Connect a Service"
                message="Requests, progress and notifications from your agents and scripts show up here."
                onAction={() => void openExternalLink(DOCS_URL, undefined, { confirmHttp: false })}
                symbol="tray"
                title="Your Inbox Is Empty"
              />
            ) : null}
            <Section>
              <Row
                accessibilityHint="Shows past notifications, Live Activities and responses"
                chevron
                onPress={() => router.push("/history")}
                symbol="clock.arrow.circlepath"
                title="History"
              />
              <Row
                accessibilityHint="Shows the durable inbox of every notification, interaction and delivery"
                chevron
                onPress={() => router.push("/activity")}
                symbol="tray.full"
                title="All Activity"
              />
            </Section>
          </>
        )}
      </List>
    </>
  );
}
