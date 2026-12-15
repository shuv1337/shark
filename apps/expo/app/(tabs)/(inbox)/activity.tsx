import type { InboxFilter, InboxItemDto } from "@hark/contracts";
import * as Notifications from "expo-notifications";
import { Redirect, Stack, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from "react-native";
import { ACTIVITY_AVATAR, ActivityRow } from "../../../src/components/inbox/activity-row";
import {
  ACTIVITY_FILTERS,
  type ActivityFeedStatus,
  activityFilterOption,
  canLoadMoreCursor,
  createCursorPageGuard,
  mergeActivityPage,
  recoverAfterFirstPageFailure,
} from "../../../src/lib/activity-feed";
import { api } from "../../../src/lib/api";
import { getDirectoryGeneration, refreshDirectory } from "../../../src/lib/app-directory";
import { useSession } from "../../../src/lib/auth";
import { getInboxCacheGeneration } from "../../../src/lib/inbox-cache";
import {
  isSimulatorPreview,
  previewInboxItems,
  previewItemsForFilter,
} from "../../../src/lib/inbox-preview";
import { createRefreshSequence, runGenerationAwareRefresh } from "../../../src/lib/inbox-refresh";
import { Button } from "../../../src/ui/button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../../src/ui/empty-state";
import {
  FilterLine,
  PlainSeparator,
  useHorizontalSafeArea,
  useScreenMargin,
  useTextMeasure,
} from "../../../src/ui/list";
import { StatusDot } from "../../../src/ui/status-dot";
import { Text } from "../../../src/ui/text";
import { colors, metrics, space } from "../../../src/ui/tokens";

/**
 * Durable inbox screen reachable as "All Activity" from the Inbox root.
 * Plain list with cursor pagination, native toolbar filter menu, and
 * generation-aware refreshes so stale responses never leak across filters
 * or accounts.
 */
export default function ActivityScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const router = useRouter();
  const margin = useScreenMargin();
  const safeArea = useHorizontalSafeArea();
  const measure = useTextMeasure();

  const [filter, setFilter] = useState<InboxFilter>("all");
  const [items, setItems] = useState<InboxItemDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [unresolvedCount, setUnresolvedCount] = useState(0);
  const [status, setStatus] = useState<ActivityFeedStatus>("loading");
  const [failure, setFailure] = useState<"network" | "other">("other");
  const [refreshing, setRefreshing] = useState(false);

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

  const loadFirstPage = useCallback(
    async (target: InboxFilter): Promise<"applied" | "superseded" | "inactive"> => {
      // Save cursor before page 1 starts so a same-filter refresh failure keeps
      // rows and restores the cursor while still blocking load-more mid-refresh.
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
            const directoryGeneration = getDirectoryGeneration();
            if (isSimulatorPreview) {
              return {
                items: previewItemsForFilter(target),
                nextCursor: null as string | null,
                unresolvedCount: previewInboxItems.filter((item) => item.needsAction).length,
                directoryGeneration,
              };
            }
            const result = await api.listInbox(target);
            return {
              items: result.items,
              nextCursor: result.nextCursor,
              unresolvedCount: result.unresolvedCount,
              directoryGeneration,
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
            setNextCursor(result.nextCursor);
            setUnresolvedCount(result.unresolvedCount);
            setStatus("idle");
            loadedOnce.current = true;
            if (!isSimulatorPreview && result.directoryGeneration === getDirectoryGeneration()) {
              void refreshDirectory().catch(() => {});
            }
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
          setFailure(isNetworkError(error) ? "network" : "other");
          setStatus(recovered.status);
        }
        return "applied";
      } finally {
        cursorGuard.endFirstPage(firstPageToken);
      }
    },
    [cursorGuard, refreshSequence],
  );

  useFocusEffect(
    useCallback(() => {
      if (!signedIn) return;
      if (!loadedOnce.current) setStatus("loading");
      void loadFirstPage(filter);
    }, [filter, loadFirstPage, signedIn]),
  );

  useEffect(() => {
    if (!signedIn) return;
    const subscription = Notifications.addNotificationReceivedListener(() => {
      if (mounted.current && readyRef.current) {
        void loadFirstPage(filter);
      }
    });
    return () => subscription.remove();
  }, [filter, loadFirstPage, signedIn]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await loadFirstPage(filter);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };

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
      const result = await api.listInbox(filter, cursor);
      if (!cursorGuard.isCurrent(snap)) return;
      setItems((current) => {
        const merged = mergeActivityPage(current, result.items, true);
        itemsRef.current = merged;
        return merged;
      });
      nextCursorRef.current = result.nextCursor;
      statusRef.current = "idle";
      setNextCursor(result.nextCursor);
      setUnresolvedCount(result.unresolvedCount);
      setStatus("idle");
    } catch {
      if (!cursorGuard.isCurrent(snap)) return;
      statusRef.current = "moreFailed";
      setStatus("moreFailed");
    }
  };

  const choose = useCallback(
    (value: InboxFilter) => {
      if (value === filter) return;
      loadedOnce.current = false;
      cursorGuard.invalidate();
      savedCursorRef.current = null;
      itemsRef.current = [];
      nextCursorRef.current = null;
      statusRef.current = "loading";
      setItems([]);
      setNextCursor(null);
      setStatus("loading");
      setFilter(value);
    },
    [cursorGuard, filter],
  );

  const openDetail = useCallback(
    (item: InboxItemDto) => {
      const navigationIds = JSON.stringify(itemsRef.current.map((entry) => entry.id));
      router.push({ pathname: "/inbox-detail", params: { id: item.id, navigationIds } });
    },
    [router],
  );

  const renderItem = useCallback(
    ({ item }: { item: InboxItemDto }) => (
      <ActivityRow item={item} margin={margin} onPress={openDetail} />
    ),
    [margin, openDetail],
  );

  const currentFilter = activityFilterOption(filter);
  const separatorInset = margin + ACTIVITY_AVATAR + metrics.rowAccessoryGap;
  const Separator = useCallback(() => <PlainSeparator inset={separatorInset} />, [separatorInset]);

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  const header =
    filter !== "all" ? (
      <FilterLine label={currentFilter.label} margin={margin} onShowAll={() => choose("all")} />
    ) : unresolvedCount > 0 && status !== "loading" && status !== "error" ? (
      <View style={[styles.waitingLine, { paddingHorizontal: margin }]}>
        <View style={[styles.waitingCopy, measure]}>
          <StatusDot color="warning" size={8} />
          <Text color="secondaryLabel" variant="footnote">
            {`${unresolvedCount} waiting for response`}
          </Text>
        </View>
        <Button
          accessibilityHint="Filters to items needing action"
          onPress={() => choose("needs_action")}
          title="Show"
          variant="plain"
        />
      </View>
    ) : null;

  return (
    <>
      <Stack.Screen options={{ title: "All Activity" }} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Menu
          accessibilityLabel="Filter"
          icon={
            filter === "all"
              ? "line.3.horizontal.decrease.circle"
              : "line.3.horizontal.decrease.circle.fill"
          }
        >
          {ACTIVITY_FILTERS.map((option) => (
            <Stack.Toolbar.MenuAction
              isOn={option.value === filter}
              key={option.value}
              onPress={() => choose(option.value)}
            >
              {option.label}
            </Stack.Toolbar.MenuAction>
          ))}
        </Stack.Toolbar.Menu>
      </Stack.Toolbar>
      <FlatList
        ItemSeparatorComponent={Separator}
        ListEmptyComponent={
          status === "loading" ? (
            <LoadingState />
          ) : status === "error" ? (
            <ErrorState
              network={failure === "network"}
              onRetry={() => {
                setStatus("loading");
                void loadFirstPage(filter);
              }}
              title="Couldn’t Load Activity"
            />
          ) : (
            <EmptyState message={currentFilter.message} symbol="tray" title={currentFilter.empty} />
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
                Couldn’t load older activity.
              </Text>
              <Button onPress={() => void loadMore(true)} title="Try Again" variant="plain" />
            </View>
          ) : null
        }
        ListHeaderComponent={header}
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
  waitingLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
    paddingVertical: space.xxs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.separator,
  },
  waitingCopy: {
    minWidth: 0,
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  footer: {
    alignItems: "center",
    gap: space.xs,
    paddingVertical: space.l,
  },
});
