import type { InboxActivityDto } from "@hark/contracts";
import { Stack } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from "react-native";
import { HISTORY_AVATAR, HistoryRow } from "../../../src/components/inbox/history-row";
import { api } from "../../../src/lib/api";
import {
  canLoadMoreHistory,
  createHistoryPageLoader,
  HISTORY_FILTERS,
  type HistoryFilter,
  type HistoryStatus,
  historyFilterOption,
  mergeHistoryPage,
  slicePreviewHistoryPage,
  statusAfterRefreshFailure,
} from "../../../src/lib/history-feed";
import { isSimulatorPreview, previewActivity } from "../../../src/lib/inbox-preview";
import { Button } from "../../../src/ui/button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../../src/ui/empty-state";
import {
  FilterLine,
  PlainSeparator,
  useHorizontalSafeArea,
  useScreenMargin,
} from "../../../src/ui/list";
import { Text } from "../../../src/ui/text";
import { colors, metrics, space } from "../../../src/ui/tokens";

/**
 * History: everything that already happened, newest first, in a plain list
 * that loads the next page as you scroll. The filter is a native toolbar menu
 * instead of chips.
 */
export default function HistoryScreen() {
  const margin = useScreenMargin();
  const safeArea = useHorizontalSafeArea();
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [items, setItems] = useState<InboxActivityDto[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<HistoryStatus>("loading");
  const [failure, setFailure] = useState<"network" | "other">("other");
  const [refreshing, setRefreshing] = useState(false);
  const page = useRef(0);
  const loader = useRef(
    createHistoryPageLoader(async (target, pageIndex) =>
      isSimulatorPreview
        ? slicePreviewHistoryPage(previewActivity, target, pageIndex)
        : api.listActivityFeed(target, pageIndex),
    ),
  ).current;

  const reload = useCallback(
    (target: HistoryFilter) => {
      setStatus("loading");
      void loader.load(
        target,
        0,
        (result) => {
          page.current = 0;
          setItems(mergeHistoryPage([], result.items, 0));
          setTotal(result.total);
          setStatus("idle");
        },
        (error) => {
          setFailure(isNetworkError(error) ? "network" : "other");
          setStatus("error");
        },
      );
    },
    [loader],
  );

  useEffect(() => {
    reload(filter);
  }, [filter, reload]);

  const loadMore = (retry = false) => {
    if (!canLoadMoreHistory(items.length, total, status, retry)) return;
    setStatus("more");
    const nextPage = page.current + 1;
    void loader.load(
      filter,
      nextPage,
      (result) => {
        page.current = nextPage;
        setItems((current) => mergeHistoryPage(current, result.items, nextPage));
        setTotal(result.total);
        setStatus("idle");
      },
      () => {
        setStatus("moreFailed");
      },
    );
  };

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await loader.load(
        filter,
        0,
        (result) => {
          page.current = 0;
          setItems(mergeHistoryPage([], result.items, 0));
          setTotal(result.total);
          setStatus("idle");
        },
        () => {
          // Keep the rows already on screen, and restore a retryable status if
          // this failed refresh superseded an in-flight page load.
          setStatus((currentStatus) =>
            statusAfterRefreshFailure(currentStatus, itemsRef.current.length > 0),
          );
        },
      );
    } finally {
      setRefreshing(false);
    }
  };

  const choose = (value: HistoryFilter) => {
    if (value === filter) return;
    setItems([]);
    setTotal(0);
    setFilter(value);
  };

  const current = historyFilterOption(filter);
  const separatorInset = margin + HISTORY_AVATAR + metrics.rowAccessoryGap;

  const navigationIds = JSON.stringify(
    items.filter((item) => item.kind === "notification").map((item) => item.id),
  );
  const renderItem = useCallback(
    ({ item }: { item: InboxActivityDto }) => (
      <HistoryRow item={item} margin={margin} navigationIds={navigationIds} />
    ),
    [margin, navigationIds],
  );
  const Separator = useCallback(() => <PlainSeparator inset={separatorInset} />, [separatorInset]);

  return (
    <>
      <Stack.Screen options={{ title: "History" }} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Menu
          accessibilityLabel="Filter"
          icon={
            filter === "all"
              ? "line.3.horizontal.decrease.circle"
              : "line.3.horizontal.decrease.circle.fill"
          }
        >
          {HISTORY_FILTERS.map((option) => (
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
              onRetry={() => reload(filter)}
              title="Couldn’t Load History"
            />
          ) : (
            <EmptyState
              message={current.message}
              symbol="clock.arrow.circlepath"
              title={current.empty}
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
                Couldn’t load more activity.
              </Text>
              <Button onPress={() => loadMore(true)} title="Try Again" variant="plain" />
            </View>
          ) : null
        }
        ListHeaderComponent={
          filter === "all" ? null : (
            <FilterLine label={current.label} margin={margin} onShowAll={() => choose("all")} />
          )
        }
        contentContainerStyle={safeArea}
        contentInsetAdjustmentBehavior="automatic"
        data={items}
        initialNumToRender={12}
        keyExtractor={(item) => `${item.kind}-${item.id}`}
        onEndReached={() => loadMore()}
        onEndReachedThreshold={0.4}
        refreshControl={
          <RefreshControl onRefresh={() => void onRefresh()} refreshing={refreshing} />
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
