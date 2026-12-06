import type { InboxNotificationSummaryDto } from "@hark/contracts";
import { Redirect, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from "react-native";
import {
  NOTIFICATION_DOT_COLUMN,
  NOTIFICATION_DOT_GAP,
  NotificationRow,
} from "../../../../src/components/notification-row";
import {
  type ActivityFeedStatus,
  canLoadMoreCursor,
  createCursorPageGuard,
  mergeActivityPage,
  recoverAfterFirstPageFailure,
} from "../../../../src/lib/activity-feed";
import { api } from "../../../../src/lib/api";
import { changeUnreadCount } from "../../../../src/lib/app-directory";
import { useSession } from "../../../../src/lib/auth";
import { alertFailure } from "../../../../src/lib/haptics";
import { openTopLevelDestination } from "../../../../src/lib/inbox-body";
import { getInboxCacheGeneration } from "../../../../src/lib/inbox-cache";
import {
  isSimulatorPreview,
  previewNotifications,
  previewProjects,
} from "../../../../src/lib/inbox-preview";
import {
  createRefreshSequence,
  runGenerationAwareRefresh,
} from "../../../../src/lib/inbox-refresh";
import { openWebApp } from "../../../../src/lib/navigation";
import {
  canMarkAllRead,
  loadedUnreadCount,
  markLoadedItemsRead,
  normalizeReadThroughToken,
  projectSummaryUnread,
} from "../../../../src/lib/project-inbox";
import { Button } from "../../../../src/ui/button";
import {
  EmptyState,
  ErrorState,
  isNetworkError,
  LoadingState,
} from "../../../../src/ui/empty-state";
import {
  FilterLine,
  PlainSeparator,
  useHorizontalSafeArea,
  useScreenMargin,
} from "../../../../src/ui/list";
import { Text } from "../../../../src/ui/text";
import { colors, space } from "../../../../src/ui/tokens";

const PAGE_SIZE = 30;

type LoadFailure = "network" | "other";

/**
 * A project's notifications: a plain list like a Mail mailbox, newest first,
 * loading older pages as you scroll. A one-tap Unread Only filter and a More
 * menu with "Mark All as Read" replace the old chips and unlabelled icon.
 */
export default function ProjectScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const params = useLocalSearchParams<{ project: string; name?: string }>();
  const projectParam = typeof params.project === "string" ? params.project : "unfiled";
  const title = typeof params.name === "string" && params.name ? params.name : "Notifications";
  const margin = useScreenMargin();
  const safeArea = useHorizontalSafeArea();

  const [items, setItems] = useState<InboxNotificationSummaryDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  // Authoritative unread count from the project summary API. It also covers
  // unread rows beyond the loaded page, so mark-all stays available for them.
  const [summaryUnread, setSummaryUnread] = useState<number | null>(null);
  const [status, setStatus] = useState<ActivityFeedStatus>("loading");
  const [refreshing, setRefreshing] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [loadFailure, setLoadFailure] = useState<LoadFailure>("other");
  // Server-issued snapshot boundary for mark-all-read: the server only marks
  // rows this token covered, so notifications arriving after the load stay
  // unread even when their timestamps tie with the newest loaded row.
  const [readThrough, setReadThrough] = useState<string | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const nextCursorRef = useRef(nextCursor);
  nextCursorRef.current = nextCursor;
  const statusRef = useRef(status);
  statusRef.current = status;
  const savedCursorRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const readyRef = useRef(signedIn);
  readyRef.current = signedIn;
  const projectRef = useRef(projectParam);
  const loadedOnce = useRef(false);
  const refreshSequence = useRef(createRefreshSequence()).current;
  const cursorGuard = useRef(
    createCursorPageGuard(getInboxCacheGeneration, () => mounted.current && readyRef.current),
  ).current;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Reset per-project state if this screen is reused for another project via deep link.
  useEffect(() => {
    if (projectRef.current === projectParam) return;
    projectRef.current = projectParam;
    loadedOnce.current = false;
    cursorGuard.invalidate();
    savedCursorRef.current = null;
    itemsRef.current = [];
    nextCursorRef.current = null;
    statusRef.current = "loading";
    setItems([]);
    setNextCursor(null);
    setSummaryUnread(null);
    setReadThrough(null);
    setStatus("loading");
  }, [cursorGuard, projectParam]);

  const loadFirstPage = useCallback(
    async (unread: boolean): Promise<"applied" | "superseded" | "inactive"> => {
      // Save cursor before page 1 starts so a same-project refresh failure can
      // restore pagination while still blocking load-more during the refresh.
      const savedCursor = savedCursorRef.current ?? nextCursorRef.current;
      savedCursorRef.current = savedCursor;
      const firstPageToken = cursorGuard.beginFirstPage();
      nextCursorRef.current = null;
      setNextCursor(null);
      try {
        return await runGenerationAwareRefresh({
          sequence: refreshSequence,
          getGeneration: getInboxCacheGeneration,
          isActive: () => mounted.current && readyRef.current,
          fetch: async () => {
            if (isSimulatorPreview) {
              const filtered = unread
                ? previewNotifications.filter((item) => item.readAt === null)
                : previewNotifications;
              return {
                items: filtered,
                readThrough: "preview" as string | null,
                nextCursor: null as string | null,
                summaryUnread: projectSummaryUnread(previewProjects.projects, projectParam),
              };
            }
            const [page, projects] = await Promise.all([
              api.listInboxNotifications({ project: projectParam, unread, limit: PAGE_SIZE }),
              // The summary is an enhancement; its failure never blocks the list.
              api.listInboxProjects().catch(() => null),
            ]);
            return {
              items: page.items,
              readThrough: normalizeReadThroughToken(page.readThroughToken),
              nextCursor: page.nextCursor,
              summaryUnread: projects
                ? projectSummaryUnread(projects.projects, projectParam)
                : undefined,
            };
          },
          apply: (result, _generation, checkStatus) => {
            if (checkStatus() !== "apply" || !mounted.current) return false;
            savedCursorRef.current = null;
            const nextItems = mergeActivityPage([], result.items, false);
            itemsRef.current = nextItems;
            nextCursorRef.current = result.nextCursor;
            statusRef.current = "idle";
            setItems(nextItems);
            setReadThrough(result.readThrough);
            setNextCursor(result.nextCursor);
            if (result.summaryUnread !== undefined) setSummaryUnread(result.summaryUnread);
            loadedOnce.current = true;
            setStatus("idle");
            return true;
          },
        });
      } catch (error) {
        if (mounted.current && readyRef.current) {
          const recovered = recoverAfterFirstPageFailure({
            hasItems: itemsRef.current.length > 0,
            savedCursor,
            currentStatus: statusRef.current,
          });
          savedCursorRef.current = null;
          nextCursorRef.current = recovered.nextCursor;
          statusRef.current = recovered.status;
          setNextCursor(recovered.nextCursor);
          setLoadFailure(isNetworkError(error) ? "network" : "other");
          setStatus(recovered.status);
        }
        return "applied";
      } finally {
        cursorGuard.endFirstPage(firstPageToken);
      }
    },
    [cursorGuard, projectParam, refreshSequence],
  );

  // Reload on every focus — including the return from the detail screen,
  // which marks a notification read — and whenever the unread filter flips.
  // The shared sequence and cache generation keep re-entrant loads from racing.
  useFocusEffect(
    useCallback(() => {
      if (!signedIn) return;
      if (!loadedOnce.current) setStatus("loading");
      void loadFirstPage(unreadOnly);
    }, [loadFirstPage, signedIn, unreadOnly]),
  );

  const setFilterUnreadOnly = useCallback(
    (next: boolean) => {
      if (next === unreadOnly) return;
      loadedOnce.current = false;
      cursorGuard.invalidate();
      savedCursorRef.current = null;
      itemsRef.current = [];
      nextCursorRef.current = null;
      statusRef.current = "loading";
      setItems([]);
      setNextCursor(null);
      setReadThrough(null);
      setStatus("loading");
      setUnreadOnly(next);
    },
    [cursorGuard, unreadOnly],
  );

  const loadMore = async (retry = false) => {
    if (
      !canLoadMoreCursor(nextCursor, status, retry, cursorGuard.isFirstPageInFlight()) ||
      isSimulatorPreview ||
      !signedIn
    ) {
      return;
    }
    const cursor = nextCursor;
    if (!cursor) return;
    const snap = cursorGuard.capture();
    if (!snap) return;
    statusRef.current = "more";
    setStatus("more");
    try {
      const page = await api.listInboxNotifications({
        project: projectParam,
        unread: unreadOnly,
        cursor,
        limit: PAGE_SIZE,
      });
      if (!cursorGuard.isCurrent(snap)) return;
      setItems((current) => {
        const merged = mergeActivityPage(current, page.items, true);
        itemsRef.current = merged;
        return merged;
      });
      nextCursorRef.current = page.nextCursor;
      statusRef.current = "idle";
      setNextCursor(page.nextCursor);
      setStatus("idle");
    } catch {
      if (!cursorGuard.isCurrent(snap)) return;
      statusRef.current = "moreFailed";
      setStatus("moreFailed");
    }
  };

  const markAllRead = async () => {
    // The action is disabled without a token; this guard covers races.
    if (markingAll || !readThrough) return;
    const generation = getInboxCacheGeneration();
    setMarkingAll(true);
    try {
      if (!isSimulatorPreview) {
        // The snapshot token marks every unread row the last load observed —
        // including older rows beyond the first page — while notifications
        // arriving mid-tap stay unread even on timestamp ties.
        await changeUnreadCount(
          -(summaryUnread ?? loadedUnreadCount(items)),
          api.markAllNotificationsRead({ readThrough, project: projectParam }),
        );
      }
      if (!mounted.current || generation !== getInboxCacheGeneration()) return;
      setItems((current) => markLoadedItemsRead(current, new Date().toISOString()));
      setSummaryUnread(0);
      // Reconcile with the server in the background; the sequence drops
      // this refresh if a newer one starts first.
      if (!isSimulatorPreview) void loadFirstPage(unreadOnly);
    } catch (error) {
      if (!mounted.current || generation !== getInboxCacheGeneration()) return;
      alertFailure("Couldn’t Mark All as Read", error);
    } finally {
      if (mounted.current) setMarkingAll(false);
    }
  };

  // Row context menu: read state, then the link or app it opens.
  const toggleRead = useCallback(async (item: InboxNotificationSummaryDto) => {
    const generation = getInboxCacheGeneration();
    const markRead = item.readAt === null;
    try {
      let readAt: string | null = null;
      if (markRead) {
        readAt = isSimulatorPreview
          ? new Date().toISOString()
          : (await changeUnreadCount(-1, api.markNotificationRead(item.id))).readAt;
      } else if (!isSimulatorPreview) {
        await changeUnreadCount(1, api.markNotificationUnread(item.id));
      }
      if (!mounted.current || generation !== getInboxCacheGeneration()) return;
      setItems((current) =>
        current.map((candidate) =>
          candidate.id === item.id ? { ...candidate, readAt } : candidate,
        ),
      );
      setSummaryUnread((count) =>
        count === null ? null : Math.max(0, count + (markRead ? -1 : 1)),
      );
    } catch (error) {
      if (!mounted.current || generation !== getInboxCacheGeneration()) return;
      alertFailure("Couldn’t Update Notification", error);
    }
  }, []);
  const onToggleRead = useCallback(
    (item: InboxNotificationSummaryDto) => void toggleRead(item),
    [toggleRead],
  );
  const onOpenLink = useCallback((item: InboxNotificationSummaryDto) => {
    if (item.url) void openTopLevelDestination(item.url);
  }, []);
  const onOpenApp = useCallback((item: InboxNotificationSummaryDto) => {
    if (item.app) openWebApp(item.app.id, item.url ?? undefined);
  }, []);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await loadFirstPage(unreadOnly);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };

  const retry = () => {
    setStatus("loading");
    void loadFirstPage(unreadOnly);
  };

  const unreadCount = loadedUnreadCount(items);
  const markAllAvailable = canMarkAllRead(unreadCount, summaryUnread, readThrough);
  // Nothing to filter or mark: the project has no notifications at all.
  const emptyProject =
    status !== "loading" && status !== "error" && !unreadOnly && items.length === 0;

  const renderItem = useCallback(
    ({ item }: { item: InboxNotificationSummaryDto }) => (
      <NotificationRow
        item={item}
        margin={margin}
        onOpenApp={onOpenApp}
        onOpenLink={onOpenLink}
        onToggleRead={onToggleRead}
      />
    ),
    [margin, onOpenApp, onOpenLink, onToggleRead],
  );
  const separatorInset = margin + NOTIFICATION_DOT_COLUMN + NOTIFICATION_DOT_GAP;
  const Separator = useCallback(() => <PlainSeparator inset={separatorInset} />, [separatorInset]);

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  return (
    <>
      <Stack.Screen options={{ title }} />
      {/*
        Like Mail: one tap on the filter shows unread only (the button reads
        selected while it does); Mark All as Read stays a deliberate second
        step in More. A project with nothing in it offers neither.
      */}
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          accessibilityHint={
            unreadOnly ? "Shows all notifications" : "Shows only unread notifications"
          }
          accessibilityLabel="Unread Only"
          hidden={emptyProject}
          icon={
            unreadOnly
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease.circle"
          }
          onPress={() => setFilterUnreadOnly(!unreadOnly)}
          selected={unreadOnly}
        />
        <Stack.Toolbar.Menu accessibilityLabel="More" hidden={emptyProject} icon="ellipsis">
          <Stack.Toolbar.MenuAction
            disabled={markingAll || !markAllAvailable}
            icon="envelope.open"
            onPress={() => void markAllRead()}
          >
            Mark All as Read
          </Stack.Toolbar.MenuAction>
        </Stack.Toolbar.Menu>
      </Stack.Toolbar>
      <FlatList
        ItemSeparatorComponent={Separator}
        ListHeaderComponent={
          unreadOnly ? (
            <FilterLine
              label="Unread"
              margin={margin}
              onShowAll={() => setFilterUnreadOnly(false)}
            />
          ) : null
        }
        ListEmptyComponent={
          status === "loading" ? (
            <LoadingState />
          ) : status === "error" ? (
            <ErrorState
              network={loadFailure === "network"}
              onRetry={retry}
              title="Couldn’t Load Notifications"
            />
          ) : unreadOnly ? (
            <EmptyState
              message="You’ve read everything in this project."
              symbol="tray"
              title="No Unread Notifications"
            />
          ) : (
            <EmptyState
              message="Notifications sent to this project show up here."
              symbol="tray"
              title="No Notifications"
            />
          )
        }
        ListFooterComponent={
          status === "more" ? (
            <View style={styles.footer}>
              <ActivityIndicator accessibilityLabel="Loading more" />
            </View>
          ) : status === "moreFailed" ? (
            <View style={styles.footer}>
              <Text align="center" color="secondaryLabel" variant="footnote">
                Couldn’t load more notifications.
              </Text>
              <Button onPress={() => void loadMore(true)} title="Try Again" variant="plain" />
            </View>
          ) : null
        }
        contentContainerStyle={safeArea}
        contentInsetAdjustmentBehavior="automatic"
        data={status === "loading" || status === "error" ? [] : items}
        initialNumToRender={12}
        keyExtractor={(item) => item.id}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.4}
        refreshControl={
          status === "loading" ? undefined : (
            <RefreshControl onRefresh={() => void onRefresh()} refreshing={refreshing} />
          )
        }
        renderItem={renderItem}
        style={styles.list}
        windowSize={7}
      />
    </>
  );
}

const styles = StyleSheet.create({
  list: {
    flex: 1,
    backgroundColor: colors.background,
  },
  footer: {
    alignItems: "center",
    gap: space.xs,
    paddingVertical: space.l,
  },
});
