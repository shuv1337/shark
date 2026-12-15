import type { InboxNotificationDetailDto } from "@hark/contracts";
import {
  Redirect,
  Stack,
  useIsFocused,
  useIsPreview,
  useLocalSearchParams,
  useRouter,
} from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AppIcon } from "../../../../src/components/app-icon";
import { BodyText } from "../../../../src/components/inbox/body-text";
import {
  type NotificationTouchHandlers,
  useNotificationNavigation,
} from "../../../../src/components/inbox/notification-navigation";
import { api, classifyNotificationDetailFailure } from "../../../../src/lib/api";
import { changeUnreadCount } from "../../../../src/lib/app-directory";
import { useSession } from "../../../../src/lib/auth";
import { formatDateTime } from "../../../../src/lib/dates";
import { alertFailure } from "../../../../src/lib/haptics";
import { openTopLevelDestination } from "../../../../src/lib/inbox-body";
import { getInboxCacheGeneration } from "../../../../src/lib/inbox-cache";
import { isSimulatorPreview, previewNotificationDetail } from "../../../../src/lib/inbox-preview";
import {
  createRefreshSequence,
  runGenerationAwareRefresh,
} from "../../../../src/lib/inbox-refresh";
import { openWebApp } from "../../../../src/lib/navigation";
import {
  appDestinationLabel,
  distinctProjectName,
  notificationStatusLabel,
  openLinkLabel,
} from "../../../../src/lib/notification-format";
import {
  enqueueNotificationReadWrite,
  recordConfirmedNotificationReadAt,
} from "../../../../src/lib/notification-read-queue";
import { spoken } from "../../../../src/ui/a11y";
import { SourceAvatar } from "../../../../src/ui/avatar";
import { Button } from "../../../../src/ui/button";
import {
  EmptyState,
  ErrorState,
  isNetworkError,
  LoadingState,
} from "../../../../src/ui/empty-state";
import {
  ActionRow,
  Cell,
  LabeledRow,
  List,
  Section,
  useStackedRows,
} from "../../../../src/ui/list";
import { Text } from "../../../../src/ui/text";
import { metrics, space } from "../../../../src/ui/tokens";

const NO_TITLE = { title: "" };

type Failure = "not_found" | "network" | "other";

/**
 * One notification, read like a message: who sent it and when, the title, the
 * body with tappable links, then what it opens (its web app or link) and the
 * delivery details. Opening it marks it read (except while previewed), and all
 * read/unread writes run through the app-level serializer so Mark as Unread +
 * immediate Back still reaches the server and failures roll back to the last
 * confirmed server value.
 */
export default function NotificationDetailScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const router = useRouter();
  const previewed = useIsPreview();
  // A touch-and-hold preview also prefetches this screen as a hidden,
  // unfocused route; only the screen people actually opened marks read.
  const focused = useIsFocused();
  // At accessibility sizes the 680-pt column leaves about 30 characters a
  // line on iPad, so the text uses the full width (as the Inbox does).
  const wide = useStackedRows();
  const params = useLocalSearchParams<{ id: string; navigationIds?: string }>();
  const compositeId = typeof params.id === "string" ? params.id : "";

  const [notification, setNotification] = useState<InboxNotificationDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<Failure | null>(null);

  // Opening marks read once per notification & generation; toggling it back to
  // unread here must stick. Keyed by generation + ID: a deep link can reuse
  // this screen for another notification.
  const markedOnOpen = useRef<string | null>(null);
  // A copy prefetched by a touch-and-hold preview loads while hidden and is
  // the screen a later tap opens; by then its read state may have changed
  // (the row's own Mark as Unread), so it reloads when it comes into view.
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const loadedHidden = useRef(false);
  const mounted = useRef(true);
  const readyRef = useRef(signedIn);
  readyRef.current = signedIn;
  const refreshSequence = useRef(createRefreshSequence()).current;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!compositeId) {
      setNotification(null);
      setFailure("not_found");
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailure(null);
    try {
      const outcome = await runGenerationAwareRefresh({
        sequence: refreshSequence,
        getGeneration: getInboxCacheGeneration,
        isActive: () => mounted.current && readyRef.current,
        fetch: async () => {
          if (isSimulatorPreview) {
            return previewNotificationDetail(compositeId);
          }
          const result = await api.getInboxNotification(compositeId);
          return result.notification;
        },
        apply: (next, _generation, checkStatus) => {
          if (checkStatus() !== "apply" || !mounted.current) return false;
          loadedHidden.current = !focusedRef.current;
          recordConfirmedNotificationReadAt(next.id, next.readAt);
          setNotification(next);
          setFailure(null);
          return true;
        },
      });
      if (mounted.current && outcome === "applied") {
        setLoading(false);
      }
    } catch (error) {
      if (!mounted.current || !readyRef.current) return;
      const kind = classifyNotificationDetailFailure(error);
      if (kind === "not_found") {
        // A modern server confirmed the notification is gone.
        setFailure("not_found");
      } else if (kind === "unsupported_server") {
        // Old or self-hosted servers have no detail route; a push tap lands
        // here anyway, so return to the Inbox instead of a dead end.
        router.replace("/inbox");
        return;
      } else {
        setFailure(isNetworkError(error) ? "network" : "other");
      }
      setLoading(false);
    }
  }, [compositeId, refreshSequence, router]);

  useEffect(() => {
    if (!signedIn) return;
    // Never show the previous notification while another one loads.
    setNotification((current) => (current && current.id !== compositeId ? null : current));
    void load();
  }, [compositeId, load, signedIn]);

  useEffect(() => {
    if (!signedIn || !focused || previewed || !loadedHidden.current) return;
    loadedHidden.current = false;
    void load();
  }, [focused, load, previewed, signedIn]);

  // Mark read only after the full content loaded, and never while the screen
  // is a touch-and-hold preview or its prefetched copy (it may never be
  // opened). Serialized through the app-level read queue so an explicit
  // "Mark as Unread" + immediate Back still runs on the server and wins.
  const unreadOnArrival = notification?.id === compositeId && notification.readAt === null;
  useLayoutEffect(() => {
    const generation = getInboxCacheGeneration();
    const openKey = `${generation}:${compositeId}`;
    if (previewed || !focused || !unreadOnArrival || markedOnOpen.current === openKey) return;
    if (isSimulatorPreview) return;
    markedOnOpen.current = openKey;
    const targetId = compositeId;
    const sameNotification = (current: InboxNotificationDetailDto | null) =>
      current !== null && current.id === targetId;
    setNotification((current) =>
      sameNotification(current) && current
        ? { ...current, readAt: new Date().toISOString() }
        : current,
    );
    void enqueueNotificationReadWrite(targetId, {
      initialConfirmedReadAt: null,
      isMounted: () => mounted.current && readyRef.current,
      write: async () => (await changeUnreadCount(-1, api.markNotificationRead(targetId))).readAt,
      onLatestSuccess: (settledReadAt) => {
        setNotification((current) =>
          sameNotification(current) && current ? { ...current, readAt: settledReadAt } : current,
        );
      },
      onLatestError: (_error, lastConfirmedReadAt) => {
        // Roll back to the last confirmed server value (never a loop retry).
        setNotification((current) =>
          sameNotification(current) && current
            ? { ...current, readAt: lastConfirmedReadAt }
            : current,
        );
      },
    });
  }, [compositeId, focused, previewed, unreadOnArrival]);

  const toggleRead = () => {
    if (!notification) return;
    const generation = getInboxCacheGeneration();
    const targetId = notification.id;
    const markRead = notification.readAt === null;
    // Whatever happens next is the person's choice, not the automatic mark.
    markedOnOpen.current = `${generation}:${targetId}`;
    const optimisticReadAt = markRead ? new Date().toISOString() : null;
    setNotification((current) =>
      current && current.id === targetId ? { ...current, readAt: optimisticReadAt } : current,
    );
    void enqueueNotificationReadWrite(targetId, {
      initialConfirmedReadAt: notification.readAt,
      isMounted: () => mounted.current && readyRef.current,
      write: async () => {
        if (markRead) {
          const marked = isSimulatorPreview
            ? { readAt: optimisticReadAt ?? new Date().toISOString() }
            : await changeUnreadCount(-1, api.markNotificationRead(targetId));
          return marked.readAt;
        }
        if (!isSimulatorPreview) {
          await changeUnreadCount(1, api.markNotificationUnread(targetId));
        }
        return null;
      },
      onLatestSuccess: (settledReadAt) => {
        setNotification((current) =>
          current && current.id === targetId ? { ...current, readAt: settledReadAt } : current,
        );
      },
      onLatestError: (error, lastConfirmedReadAt) => {
        setNotification((current) =>
          current && current.id === targetId
            ? { ...current, readAt: lastConfirmedReadAt }
            : current,
        );
        alertFailure("Couldn’t Update Notification", error);
      },
    });
  };

  const navigation = useNotificationNavigation(
    compositeId,
    params.navigationIds,
    (id) =>
      router.replace({
        pathname: "/notification/[id]",
        params: { id, navigationIds: params.navigationIds },
      }),
    signedIn && focused && !previewed,
  );

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  const read = notification?.readAt != null;

  return (
    <>
      {/* A preview has no header; its navigation object must not be touched. */}
      {previewed ? null : <Stack.Screen options={NO_TITLE} />}
      {/*
        Present and enabled from the first frame, so it slides in with the
        push instead of changing after it. While loading it reads "Mark as
        Unread" (opening a notification marks it read) and a tap does nothing.
      */}
      {previewed ? null : (
        <Stack.Toolbar placement="right">
          {navigation.buttons}
          <Stack.Toolbar.Button hidden={!notification && !loading} onPress={() => toggleRead()}>
            {notification && !read ? "Mark as Read" : "Mark as Unread"}
          </Stack.Toolbar.Button>
        </Stack.Toolbar>
      )}
      <List key={compositeId} reading={!wide}>
        {notification ? (
          <NotificationContent
            notification={notification}
            touchHandlers={navigation.touchHandlers}
          />
        ) : loading ? (
          <LoadingState />
        ) : failure === "not_found" ? (
          <EmptyState
            message="It was removed or it expired."
            symbol="tray"
            title="Notification Unavailable"
          />
        ) : (
          <ErrorState
            network={failure === "network"}
            onRetry={() => void load()}
            title="Couldn’t Load Notification"
          />
        )}
      </List>
    </>
  );
}

function NotificationContent({
  notification,
  touchHandlers,
}: {
  notification: InboxNotificationDetailDto;
  touchHandlers?: NotificationTouchHandlers;
}) {
  const { app, url } = notification;
  const received = formatDateTime(notification.createdAt);
  const projectName = distinctProjectName(notification.projectName, notification.sourceName);
  return (
    <>
      <View {...touchHandlers}>
        <View
          accessibilityLabel={spoken(
            projectName ? `${notification.sourceName}, ${projectName}` : notification.sourceName,
            received,
          )}
          accessible
          style={styles.source}
        >
          <SourceAvatar
            name={notification.sourceName}
            size={32}
            url={notification.sourceImageUrl}
          />
          <View style={styles.sourceCopy}>
            <Text color="secondaryLabel" variant="subheadline">
              <Text variant="subheadline" weight="600">
                {notification.sourceName}
              </Text>
              {/* A no-break space: a wrapped line never starts with the "·". */}
              {projectName ? `\u00A0· ${projectName}` : ""}
            </Text>
            <Text color="tertiaryLabel" variant="footnote">
              {received}
            </Text>
          </View>
        </View>
        <Text accessibilityRole="header" selectable style={styles.title} variant="title2">
          {notification.title}
        </Text>
      </View>
      {notification.body ? (
        <BodyText body={notification.body} touchHandlers={touchHandlers} />
      ) : null}

      {app ? (
        <Section footer="Signs you in with SHark. No password needed.">
          <Cell style={styles.appCell}>
            <View
              accessibilityLabel={spoken(app.name, appDestinationLabel(app.origin, url))}
              accessible
              style={styles.appIdentity}
            >
              <AppIcon iconUrl={app.iconUrl} name={app.name} size={44} />
              <View style={styles.appCopy}>
                <Text variant="headline">{app.name}</Text>
                <Text color="secondaryLabel" variant="footnote">
                  {appDestinationLabel(app.origin, url)}
                </Text>
              </View>
            </View>
            <Button
              accessibilityHint="Opens the app signed in with SHark"
              onPress={() => openWebApp(app.id, url ?? undefined)}
              size="large"
              title={`Open ${app.name}`}
              variant="prominent"
            />
          </Cell>
        </Section>
      ) : url ? (
        // A row, not a bordered button: the button's fill disappears on the
        // grouped background.
        <Section>
          <ActionRow
            accessibilityHint="Opens in Safari or the app it belongs to"
            onPress={() => void openTopLevelDestination(url)}
            symbol="arrow.up.right.square"
            title={openLinkLabel(url)}
          />
        </Section>
      ) : null}

      <Section title="Details">
        <LabeledRow label="Received" selectable value={received} />
        {notification.status ? (
          <LabeledRow label="Delivery" value={notificationStatusLabel(notification.status)} />
        ) : null}
        <LabeledRow label="State" value={notification.readAt ? "Read" : "Unread"} />
      </Section>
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
  appCell: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.m,
    paddingVertical: space.m,
  },
  appIdentity: {
    flexDirection: "row",
    alignItems: "center",
    gap: metrics.rowAccessoryGap,
  },
  appCopy: {
    minWidth: 0,
    flex: 1,
    gap: 2,
  },
});
