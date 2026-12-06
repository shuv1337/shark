import { Redirect, Stack } from "expo-router";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { StyleSheet, View } from "react-native";
import { BodyText } from "../../../src/components/inbox/body-text";
import { useSession } from "../../../src/lib/auth";
import { formatDateTime } from "../../../src/lib/dates";
import { getInboxCacheGeneration } from "../../../src/lib/inbox-cache";
import { isSimulatorPreview, previewViewer } from "../../../src/lib/inbox-preview";
import {
  clearNotificationDetail,
  getNotificationDetail,
  type NotificationDetail,
  subscribeNotificationDetail,
} from "../../../src/lib/notification-detail";
import { spoken } from "../../../src/ui/a11y";
import { SourceAvatar } from "../../../src/ui/avatar";
import { EmptyState } from "../../../src/ui/empty-state";
import { LabeledRow, List, Section, useStackedRows } from "../../../src/ui/list";
import { Text } from "../../../src/ui/text";
import { space } from "../../../src/ui/tokens";

/**
 * Fallback notification-tap landing when a tapped push carries no durable
 * `inboxId`. Subscribes to the user/generation-scoped detail store so warm
 * taps update in place without leaking across accounts.
 */
export default function NotificationDetailScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const activeUserId = session?.user.id ?? (isSimulatorPreview ? previewViewer.userId : null);
  const signedIn = Boolean(activeUserId);
  const wide = useStackedRows();
  const getScopedDetail = useCallback(
    () =>
      getNotificationDetail({
        userId: activeUserId,
        generation: getInboxCacheGeneration(),
      }),
    [activeUserId],
  );
  const detail = useSyncExternalStore(subscribeNotificationDetail, getScopedDetail);
  const shownDetailRef = useRef<NotificationDetail | null>(null);
  shownDetailRef.current = detail;

  useEffect(() => () => clearNotificationDetail(shownDetailRef.current), []);

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  const sourceName = detail?.sourceName ?? "SHark";
  const received = detail ? formatDateTime(detail.receivedAt) : "";

  return (
    <>
      <Stack.Screen options={{ title: "Notification" }} />
      <List reading={!wide}>
        {detail ? (
          <>
            <View
              accessibilityLabel={spoken(sourceName, received)}
              accessible
              style={styles.source}
            >
              <SourceAvatar name={sourceName} size={32} url={detail.avatarUrl} />
              <View style={styles.sourceCopy}>
                <Text variant="subheadline" weight="600">
                  {sourceName}
                </Text>
                <Text color="tertiaryLabel" variant="footnote">
                  {received}
                </Text>
              </View>
            </View>
            <Text accessibilityRole="header" selectable style={styles.title} variant="title2">
              {detail.title}
            </Text>
            {detail.body ? <BodyText body={detail.body} /> : null}
            <Section title="Details">
              <LabeledRow label="From" value={sourceName} />
              <LabeledRow label="Received" selectable value={received} />
            </Section>
          </>
        ) : (
          <EmptyState
            message="Return to All Activity to view delivered events."
            symbol="tray"
            title="Notification Unavailable"
          />
        )}
      </List>
    </>
  );
}

const styles = StyleSheet.create({
  source: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.s,
    marginTop: space.xs,
  },
  sourceCopy: {
    minWidth: 0,
    flex: 1,
  },
  title: {
    marginTop: space.l,
  },
});
