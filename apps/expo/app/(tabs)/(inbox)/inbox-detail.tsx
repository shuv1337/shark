import type { InboxDetailDto } from "@hark/contracts";
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Image, StyleSheet, TextInput, useColorScheme, View } from "react-native";
import { BodyText } from "../../../src/components/inbox/body-text";
import { ApiError, api } from "../../../src/lib/api";
import { getDirectoryGeneration, refreshDirectory } from "../../../src/lib/app-directory";
import { useSession } from "../../../src/lib/auth";
import { formatDateTime } from "../../../src/lib/dates";
import { alertFailure, haptic } from "../../../src/lib/haptics";
import { openTopLevelDestination } from "../../../src/lib/inbox-body";
import { answerFailure, getInboxCacheGeneration } from "../../../src/lib/inbox-cache";
import { isSimulatorPreview, previewInboxDetailForId } from "../../../src/lib/inbox-preview";
import { createRefreshSequence, runGenerationAwareRefresh } from "../../../src/lib/inbox-refresh";
import { submitInboxInteraction } from "../../../src/lib/interactions";
import {
  deliverySummaryLabel,
  openLinkLabel,
  timelineEventLabel,
} from "../../../src/lib/notification-format";
import { spoken } from "../../../src/ui/a11y";
import { SourceAvatar } from "../../../src/ui/avatar";
import { Button } from "../../../src/ui/button";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../../src/ui/empty-state";
import { ActionRow, Cell, LabeledRow, List, Section, useStackedRows } from "../../../src/ui/list";
import { StatusDot } from "../../../src/ui/status-dot";
import { Text } from "../../../src/ui/text";
import { colors, paletteForScheme, radius, space, typography } from "../../../src/ui/tokens";

type LoadFailure = "not_found" | "network" | "other";

/**
 * Durable inbox item detail and notification-tap landing. Built on `List` and
 * `src/ui` primitives with generation-aware loading and interaction submission.
 */
export default function InboxDetailScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const wide = useStackedRows();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = typeof params.id === "string" ? params.id : "";

  const [detail, setDetail] = useState<InboxDetailDto | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [reply, setReply] = useState("");
  const [responding, setResponding] = useState(false);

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
    if (!id) {
      setDetail(null);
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
          const directoryGeneration = getDirectoryGeneration();
          if (isSimulatorPreview && id.startsWith("preview-")) {
            return { value: previewInboxDetailForId(id), directoryGeneration };
          }
          const value = await api.getInboxItem(id);
          return { value, directoryGeneration };
        },
        apply: ({ value, directoryGeneration }, cacheGeneration, checkStatus) => {
          if (checkStatus() !== "apply" || !mounted.current) return false;
          setDetail(value);
          setFailure(null);
          if (!(isSimulatorPreview && id.startsWith("preview-"))) {
            void api
              .markInboxItemRead(id)
              .then(() => {
                if (
                  !value.item.readAt &&
                  cacheGeneration === getInboxCacheGeneration() &&
                  directoryGeneration === getDirectoryGeneration()
                ) {
                  void refreshDirectory().catch(() => {});
                }
              })
              .catch(() => {});
          }
          return true;
        },
      });
      if (mounted.current && outcome === "applied") {
        setLoading(false);
      }
    } catch (reason) {
      if (!mounted.current || !readyRef.current) return;
      if (reason instanceof ApiError && reason.status === 404) {
        setFailure("not_found");
      } else {
        setFailure(isNetworkError(reason) ? "network" : "other");
      }
      setLoading(false);
    }
  }, [id, refreshSequence]);

  useEffect(() => {
    if (!signedIn) return;
    setDetail((current) => (current && current.item.id !== id ? null : current));
    setReply("");
    void load();
  }, [id, load, signedIn]);

  const respond = async (action: "approve" | "deny" | "yes" | "no" | "reply") => {
    const available = detail?.item.action;
    if (!available || responding) return;
    if (action === "reply" && !reply.trim()) return;
    const cacheGeneration = getInboxCacheGeneration();
    const directoryGeneration = getDirectoryGeneration();
    setResponding(true);
    try {
      if (isSimulatorPreview && id.startsWith("preview-")) {
        haptic.success();
        setDetail((current) =>
          current
            ? {
                ...current,
                item: {
                  ...current.item,
                  status: "completed",
                  result:
                    action === "approve"
                      ? "Approved"
                      : action === "deny"
                        ? "Denied"
                        : action === "reply"
                          ? "Replied"
                          : action === "yes"
                            ? "Yes"
                            : "No",
                  needsAction: false,
                  action: null,
                },
              }
            : current,
        );
        setReply("");
        return;
      }
      await submitInboxInteraction(
        available.interactionId,
        action === "reply"
          ? { action, response: reply.trim(), actionDigest: available.actionDigest }
          : { action, actionDigest: available.actionDigest },
      );
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      haptic.success();
      setReply("");
      await load();
      if (directoryGeneration === getDirectoryGeneration()) {
        void refreshDirectory().catch(() => {});
      }
    } catch (reason) {
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      alertFailure("Couldn’t Save Response", answerFailure(reason));
    } finally {
      if (mounted.current) setResponding(false);
    }
  };

  const dismiss = async () => {
    const available = detail?.item.action;
    if (!available || responding) return;
    const cacheGeneration = getInboxCacheGeneration();
    const directoryGeneration = getDirectoryGeneration();
    setResponding(true);
    try {
      if (isSimulatorPreview && id.startsWith("preview-")) {
        haptic.success();
        setDetail((current) =>
          current
            ? {
                ...current,
                item: {
                  ...current.item,
                  status: "canceled",
                  result: "Canceled",
                  needsAction: false,
                  action: null,
                },
              }
            : current,
        );
        return;
      }
      try {
        await api.dismissInteraction(available.interactionId);
      } catch (reason) {
        // Already resolved elsewhere; the reload shows the outcome.
        if (!(reason instanceof ApiError && reason.status === 409)) throw reason;
      }
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      haptic.success();
      setReply("");
      await load();
      if (directoryGeneration === getDirectoryGeneration()) {
        void refreshDirectory().catch(() => {});
      }
    } catch (reason) {
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      alertFailure("Couldn’t Dismiss Request", reason);
    } finally {
      if (mounted.current) setResponding(false);
    }
  };

  const confirmDismiss = () => {
    Alert.alert("Dismiss this request?", "The agent will see it as canceled.", [
      { text: "Keep", style: "cancel" },
      { text: "Dismiss", style: "destructive", onPress: () => void dismiss() },
    ]);
  };

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  return (
    <>
      <Stack.Screen options={{ title: "Notification" }} />
      <List reading={!wide}>
        {detail ? (
          <InboxDetailContent
            detail={detail}
            onDismiss={confirmDismiss}
            onReply={setReply}
            onRespond={(action) => void respond(action)}
            reply={reply}
            responding={responding}
          />
        ) : loading ? (
          <LoadingState />
        ) : failure === "not_found" ? (
          <EmptyState
            message="Return to All Activity to view delivered events."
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

function InboxDetailContent({
  detail,
  reply,
  responding,
  onDismiss,
  onReply,
  onRespond,
}: {
  detail: InboxDetailDto;
  reply: string;
  responding: boolean;
  onDismiss: () => void;
  onReply: (value: string) => void;
  onRespond: (action: "approve" | "deny" | "yes" | "no" | "reply") => void;
}) {
  const { item, events } = detail;
  const occurred = formatDateTime(item.occurredAt);
  const statusValue = (item.result ?? item.status)
    .replaceAll("_", " ")
    .replace(/^\w/, (letter) => letter.toUpperCase());

  return (
    <>
      <View accessibilityLabel={spoken(item.sourceName, occurred)} accessible style={styles.source}>
        <SourceAvatar name={item.sourceName} size={32} url={item.sourceImageUrl} />
        <View style={styles.sourceCopy}>
          <Text variant="subheadline" weight="600">
            {item.sourceName}
          </Text>
          <Text color="tertiaryLabel" variant="footnote">
            {occurred}
          </Text>
        </View>
      </View>

      <Text accessibilityRole="header" selectable style={styles.title} variant="title2">
        {item.title}
      </Text>
      {item.body ? <BodyText body={item.body} /> : null}

      {item.imageUrl ? (
        <Image
          accessibilityIgnoresInvertColors
          resizeMode="cover"
          source={{ uri: item.imageUrl }}
          style={styles.hero}
        />
      ) : null}

      {item.url ? (
        <Section>
          <ActionRow
            accessibilityHint="Opens in Safari or the app it belongs to"
            onPress={() => void openTopLevelDestination(item.url ?? "")}
            symbol="arrow.up.right.square"
            title={openLinkLabel(item.url)}
          />
        </Section>
      ) : null}

      {item.action ? (
        <ActionPanel
          action={item.action}
          onDismiss={onDismiss}
          onReply={onReply}
          onRespond={onRespond}
          reply={reply}
          responding={responding}
        />
      ) : (
        <Section title="Details">
          <LabeledRow label="Status" value={statusValue} />
          <LabeledRow label="Delivery" value={deliverySummaryLabel(item.accepted, item.failed)} />
          <LabeledRow label="Received" selectable value={occurred} />
        </Section>
      )}

      {events.length > 0 ? (
        <Section title="Timeline">
          {events.map((event) => (
            <Cell key={event.id} style={styles.timelineCell}>
              <View style={styles.timelineDotWrap}>
                <StatusDot color="accent" size={8} />
              </View>
              <View style={styles.timelineCopy}>
                <Text variant="subheadline" weight="600">
                  {event.result ?? timelineEventLabel(event.kind)}
                </Text>
                {event.detail ? (
                  <Text color="secondaryLabel" variant="footnote">
                    {event.detail}
                  </Text>
                ) : null}
                <Text color="tertiaryLabel" variant="footnote">
                  {formatDateTime(event.occurredAt)}
                </Text>
              </View>
            </Cell>
          ))}
        </Section>
      ) : null}
    </>
  );
}

function ActionPanel({
  action,
  reply,
  responding,
  onDismiss,
  onReply,
  onRespond,
}: {
  action: NonNullable<InboxDetailDto["item"]["action"]>;
  reply: string;
  responding: boolean;
  onDismiss: () => void;
  onReply: (value: string) => void;
  onRespond: (action: "approve" | "deny" | "yes" | "no" | "reply") => void;
}) {
  const stacked = useStackedRows();
  const activePalette = paletteForScheme(useColorScheme());

  if (action.kind === "reply") {
    return (
      <Section title="Reply">
        <Cell style={styles.actionCell}>
          <TextInput
            accessibilityLabel="Reply"
            editable={!responding}
            multiline
            onChangeText={onReply}
            placeholder="Write a response"
            placeholderTextColor={colors.placeholder}
            selectionColor={activePalette.accent}
            style={styles.input}
            value={reply}
          />
          <Button
            busy={responding}
            busyTitle="Sending…"
            disabled={!reply.trim()}
            onPress={() => onRespond("reply")}
            size="large"
            spinner
            title="Send Reply"
            variant="prominent"
          />
          <Button
            disabled={responding}
            onPress={onDismiss}
            title="Dismiss Request"
            variant="plain"
          />
        </Cell>
      </Section>
    );
  }

  const positive = action.kind === "approval" ? "approve" : "yes";
  const negative = action.kind === "approval" ? "deny" : "no";
  const primaryTitle = action.primaryLabel ?? (action.kind === "approval" ? "Approve" : "Yes");
  const secondaryTitle = action.secondaryLabel ?? (action.kind === "approval" ? "Deny" : "No");

  return (
    <Section title="Needs Your Response">
      <Cell style={styles.actionCell}>
        <View style={[styles.actionRow, stacked && styles.actionRowStacked]}>
          <Button
            busy={responding}
            onPress={() => onRespond(positive)}
            size="large"
            style={stacked ? undefined : styles.actionButton}
            title={primaryTitle}
            variant="prominent"
          />
          <Button
            disabled={responding}
            onPress={() => onRespond(negative)}
            size="large"
            style={stacked ? undefined : styles.actionButton}
            title={secondaryTitle}
            variant="bordered"
          />
        </View>
        <Button disabled={responding} onPress={onDismiss} title="Dismiss Request" variant="plain" />
      </Cell>
    </Section>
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
  hero: {
    width: "100%",
    height: 210,
    marginTop: space.m,
    borderRadius: radius.code,
    borderCurve: "continuous",
    backgroundColor: colors.fill,
  },
  actionCell: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.s,
    paddingVertical: space.m,
  },
  actionRow: {
    flexDirection: "row",
    gap: space.s,
  },
  actionRowStacked: {
    flexDirection: "column",
  },
  actionButton: {
    flex: 1,
  },
  input: {
    minHeight: 96,
    padding: space.s,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.separator,
    borderRadius: radius.code,
    borderCurve: "continuous",
    color: colors.label,
    backgroundColor: colors.background,
    fontSize: typography.body.fontSize,
    lineHeight: typography.body.lineHeight,
    textAlignVertical: "top",
  },
  timelineCell: {
    alignItems: "flex-start",
    gap: space.s,
    paddingVertical: space.s,
  },
  timelineDotWrap: {
    paddingTop: 6,
  },
  timelineCopy: {
    minWidth: 0,
    flex: 1,
    gap: 2,
  },
});
