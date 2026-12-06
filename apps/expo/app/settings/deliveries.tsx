import type { EventDto } from "@hark/contracts";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { FlatList, RefreshControl, StyleSheet } from "react-native";
import { DELIVERY_AVATAR, DeliveryRow } from "../../src/components/delivery-row";
import { api } from "../../src/lib/api";
import { getDirectoryGeneration } from "../../src/lib/app-directory";
import { previewEvents } from "../../src/lib/inbox-preview";
import { createRefreshSequence } from "../../src/lib/inbox-refresh";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../src/ui/empty-state";
import { PlainSeparator, useScreenMargin } from "../../src/ui/list";
import { colors, metrics } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;

type Status = "loading" | "ready" | "error";

/**
 * Recent Deliveries, pushed inside the Settings sheet: the webhooks SHark
 * received lately and whether they reached your devices. Drops stale and
 * cross-account results via sequence + directory generation checks.
 */
export default function DeliveriesScreen() {
  const margin = useScreenMargin();
  const [events, setEvents] = useState<EventDto[]>([]);
  const [status, setStatus] = useState<Status>("loading");
  const [failure, setFailure] = useState<"network" | "other">("other");
  const [refreshing, setRefreshing] = useState(false);
  const eventsJson = useRef("");
  const mounted = useRef(true);
  const refreshSequence = useRef(createRefreshSequence()).current;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const token = refreshSequence.begin();
    const generation = getDirectoryGeneration();
    const next = simulatorPreview ? previewEvents : (await api.listEvents()).events;
    if (!mounted.current || !refreshSequence.isCurrent(token)) return;
    if (generation !== getDirectoryGeneration()) return;
    setStatus("ready");
    const json = JSON.stringify(next);
    if (json === eventsJson.current) return;
    eventsJson.current = json;
    setEvents(next);
  }, [refreshSequence]);

  const reload = useCallback(() => {
    const generation = getDirectoryGeneration();
    setStatus("loading");
    void load().catch((error: unknown) => {
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      setFailure(isNetworkError(error) ? "network" : "other");
      setStatus("error");
    });
  }, [load]);

  useEffect(() => {
    reload();
    // A push is a new delivery: show it without a pull.
    const received = Notifications.addNotificationReceivedListener(() => {
      void load().catch(() => {});
    });
    return () => received.remove();
  }, [load, reload]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await load();
    } catch {
      // Keep the rows on screen.
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };

  const renderItem = useCallback(
    ({ item }: { item: EventDto }) => (
      <DeliveryRow event={item} margin={margin} ringColor="background" />
    ),
    [margin],
  );
  const separatorInset = margin + DELIVERY_AVATAR + metrics.rowAccessoryGap;
  const Separator = useCallback(() => <PlainSeparator inset={separatorInset} />, [separatorInset]);

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Screen options={{ title: "Recent Deliveries" }} />
      <FlatList
        ItemSeparatorComponent={Separator}
        ListEmptyComponent={
          status === "loading" ? (
            <LoadingState />
          ) : status === "error" ? (
            <ErrorState
              network={failure === "network"}
              onRetry={reload}
              title="Couldn’t Load Deliveries"
            />
          ) : (
            <EmptyState
              message="Webhooks you send to SHark show up here with their delivery status."
              symbol="paperplane"
              title="No Deliveries Yet"
            />
          )
        }
        contentInsetAdjustmentBehavior="automatic"
        data={events}
        initialNumToRender={12}
        keyExtractor={(item) => item.id}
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
});
