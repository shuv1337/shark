import type { InboxDetailDto } from "@hark/contracts";
import { Redirect, Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Alert, AppState, Image, StyleSheet, TextInput, useColorScheme, View } from "react-native";
import { BodyText } from "../../../src/components/inbox/body-text";
import {
  type NotificationTouchHandlers,
  useNotificationNavigation,
} from "../../../src/components/inbox/notification-navigation";
import { activityItemStateLabel } from "../../../src/lib/activity-feed";
import { ApiError, api } from "../../../src/lib/api";
import { getDirectoryGeneration, refreshDirectory } from "../../../src/lib/app-directory";
import { useSession } from "../../../src/lib/auth";
import { formatDateTime } from "../../../src/lib/dates";
import { alertFailure, haptic } from "../../../src/lib/haptics";
import { openTopLevelDestination } from "../../../src/lib/inbox-body";
import { answerFailure, getInboxCacheGeneration } from "../../../src/lib/inbox-cache";
import {
  createDetailReloadCoalescer,
  type InboxDetailActionKind,
  initialInboxDetailState,
  type OwnSubmitVerdict,
  onInboxDetailTap,
  reduceInboxDetail,
  resolveOwnSubmitAfterFlush,
  type SubmittedOutcome,
} from "../../../src/lib/inbox-detail-state";
import { isSimulatorPreview, previewInboxDetailForId } from "../../../src/lib/inbox-preview";
import { createRefreshSequence, runGenerationAwareRefresh } from "../../../src/lib/inbox-refresh";
import {
  onQueuedResponseDone,
  submitInboxInteraction,
  visitQueuedAnswers,
} from "../../../src/lib/interactions";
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
import {
  colors,
  metrics,
  paletteForScheme,
  radius,
  space,
  typography,
} from "../../../src/ui/tokens";

async function findQueuedAction(interactionId: string): Promise<InboxDetailActionKind | null> {
  let found: InboxDetailActionKind | null = null;
  try {
    await visitQueuedAnswers((answers) => {
      const match = answers.find((entry) => entry.interactionId === interactionId);
      if (match) found = match.input.action;
    });
  } catch {
    // Storage unreadable: never fabricate queued state.
  }
  return found;
}

/**
 * Durable inbox item detail and notification-tap landing. Models load, submit,
 * persisted queued state, 409 already-resolved state, and reload failures as
 * one explicit state machine.
 */
export default function InboxDetailScreen() {
  const { data: session, isPending: sessionPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const focused = useIsFocused();
  const wide = useStackedRows();
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string; navigationIds?: string }>();
  const id = typeof params.id === "string" ? params.id : "";

  const [state, dispatch] = useReducer(reduceInboxDetail, id, initialInboxDetailState);
  const [reply, setReply] = useState("");

  const stateRef = useRef(state);
  stateRef.current = state;
  const mounted = useRef(true);
  const readyRef = useRef(signedIn);
  readyRef.current = signedIn;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const currentIdRef = useRef(id);
  const ownVerdictRef = useRef<{ interactionId: string; verdict: OwnSubmitVerdict | null } | null>(
    null,
  );
  const refreshSequence = useRef(createRefreshSequence()).current;
  const reloadCoalescer = useRef(createDetailReloadCoalescer()).current;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!id) {
      dispatch({ type: "reset", id: "" });
      return;
    }
    dispatch({ type: "load_start" });
    try {
      await runGenerationAwareRefresh({
        sequence: refreshSequence,
        getGeneration: getInboxCacheGeneration,
        isActive: () => mounted.current && readyRef.current,
        fetch: async () => {
          const directoryGeneration = getDirectoryGeneration();
          if (isSimulatorPreview && id.startsWith("preview-")) {
            return {
              value: previewInboxDetailForId(id),
              queuedAction: null as InboxDetailActionKind | null,
              directoryGeneration,
            };
          }
          const value = await api.getInboxItem(id);
          const queuedAction = value.item.action
            ? await findQueuedAction(value.item.action.interactionId)
            : null;
          return { value, queuedAction, directoryGeneration };
        },
        apply: ({ value, queuedAction, directoryGeneration }, cacheGeneration, checkStatus) => {
          if (checkStatus() !== "apply" || !mounted.current) return false;
          dispatch({ type: "load_success", detail: value, queuedAction });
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
    } catch (reason) {
      if (!mounted.current || !readyRef.current) return;
      dispatch({
        type: "load_failure",
        notFound: reason instanceof ApiError && reason.status === 404,
        network: isNetworkError(reason),
      });
    }
  }, [id, refreshSequence]);

  useEffect(() => {
    if (currentIdRef.current !== id) {
      currentIdRef.current = id;
      ownVerdictRef.current = null;
      dispatch({ type: "reset", id });
      setReply("");
    }
    if (!signedIn) return;
    reloadCoalescer.markInitialLoad();
    void load();
  }, [id, load, reloadCoalescer, signedIn]);

  // Flush a deferred same-id tap reload when focus returns (e.g. sheet closed).
  useEffect(() => {
    if (!focused || !signedIn || !id) return;
    if (isSimulatorPreview && id.startsWith("preview-")) return;
    if (mounted.current && readyRef.current && reloadCoalescer.consumePendingOnFocus()) {
      void load();
    }
  }, [focused, id, load, reloadCoalescer, signedIn]);

  // Reload when another tap for this same inboxId arrives while focused on top,
  // or when the app returns to the foreground — coalesced so a background tap
  // that foregrounds the screen triggers a single GET and hidden screens stay quiet.
  useEffect(() => {
    if (!signedIn || !id) return;
    const isPreviewItem = isSimulatorPreview && id.startsWith("preview-");
    const unsubscribeTap = onInboxDetailTap((tappedId) => {
      if (
        tappedId === id &&
        !isPreviewItem &&
        mounted.current &&
        readyRef.current &&
        reloadCoalescer.shouldReloadOnTap(focusedRef.current)
      ) {
        void load();
      }
    });
    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (
        nextState === "active" &&
        !isPreviewItem &&
        mounted.current &&
        readyRef.current &&
        reloadCoalescer.shouldReloadOnActive(focusedRef.current)
      ) {
        void load();
      }
    });
    return () => {
      unsubscribeTap();
      appStateSub.remove();
    };
  }, [id, load, reloadCoalescer, signedIn]);

  // Subscribe to retry-queue verdicts for the currently displayed interaction.
  // While this screen's own submit is in flight, record `{ delivered, error }`
  // in `ownVerdictRef` so `respond` settles state, alert, and reload once.
  // Outside own submit, only alert when the refused answer belonged to this
  // screen's tracked submission (never double-alerting with Inbox).
  useEffect(() => {
    if (!signedIn) return;
    const expectedGeneration = getInboxCacheGeneration();
    return onQueuedResponseDone((interactionId, delivered, error) => {
      if (!mounted.current || !readyRef.current) return;
      if (expectedGeneration !== getInboxCacheGeneration()) return;
      const current = stateRef.current;
      if (current.kind !== "loaded") return;

      if (ownVerdictRef.current?.interactionId === interactionId) {
        ownVerdictRef.current.verdict = { interactionId, delivered, error };
        return;
      }

      const activeInteractionId =
        current.submitted?.interactionId ?? current.detail.item.action?.interactionId ?? null;
      if (activeInteractionId !== interactionId) return;
      if (delivered) {
        dispatch({ type: "queued_delivered", interactionId });
        void load();
      } else {
        const ownedHere = current.submitted?.interactionId === interactionId;
        dispatch({ type: "queued_failed", interactionId });
        if (ownedHere) {
          alertFailure("Couldn’t Save Response", answerFailure(error));
        }
        void load();
      }
    });
  }, [load, signedIn]);

  const respond = async (action: "approve" | "deny" | "yes" | "no" | "reply") => {
    if (state.kind !== "loaded" || state.submitting || state.submitted) return;
    const available = state.detail.item.action;
    if (!available) return;
    if (action === "reply" && !reply.trim()) return;
    const cacheGeneration = getInboxCacheGeneration();
    const directoryGeneration = getDirectoryGeneration();
    ownVerdictRef.current = { interactionId: available.interactionId, verdict: null };
    dispatch({ type: "submit_start" });
    try {
      if (isSimulatorPreview && id.startsWith("preview-")) {
        ownVerdictRef.current = null;
        haptic.success();
        dispatch({
          type: "submit_succeeded",
          interactionId: available.interactionId,
          action,
          queued: false,
        });
        dispatch({
          type: "load_success",
          detail: {
            ...state.detail,
            item: {
              ...state.detail.item,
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
          },
          queuedAction: null,
        });
        setReply("");
        return;
      }
      await submitInboxInteraction(
        available.interactionId,
        action === "reply"
          ? { action, response: reply.trim(), actionDigest: available.actionDigest }
          : { action, actionDigest: available.actionDigest },
      );
      const recordedVerdict =
        ownVerdictRef.current?.interactionId === available.interactionId
          ? ownVerdictRef.current.verdict
          : null;
      ownVerdictRef.current = null;
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      const stillQueued =
        recordedVerdict !== null
          ? false
          : (await findQueuedAction(available.interactionId)) !== null;
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      const resolution = resolveOwnSubmitAfterFlush({
        interactionId: available.interactionId,
        action,
        verdict: recordedVerdict,
        stillQueued,
      });
      if (resolution.kind === "refused") {
        dispatch(resolution.event);
        alertFailure("Couldn’t Save Response", answerFailure(resolution.error));
        await load();
        return;
      }
      haptic.success();
      setReply("");
      dispatch(resolution.event);
      await load();
      if (directoryGeneration === getDirectoryGeneration()) {
        void refreshDirectory().catch(() => {});
      }
    } catch (reason) {
      if (ownVerdictRef.current?.interactionId === available.interactionId) {
        ownVerdictRef.current = null;
      }
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      dispatch({ type: "submit_failed" });
      alertFailure("Couldn’t Save Response", answerFailure(reason));
    }
  };

  const dismiss = async () => {
    if (state.kind !== "loaded" || state.submitting || state.submitted) return;
    const available = state.detail.item.action;
    if (!available) return;
    const cacheGeneration = getInboxCacheGeneration();
    const directoryGeneration = getDirectoryGeneration();
    dispatch({ type: "submit_start" });
    try {
      if (isSimulatorPreview && id.startsWith("preview-")) {
        haptic.success();
        dispatch({
          type: "submit_succeeded",
          interactionId: available.interactionId,
          action: "dismiss",
          queued: false,
        });
        dispatch({
          type: "load_success",
          detail: {
            ...state.detail,
            item: {
              ...state.detail.item,
              status: "canceled",
              result: "Canceled",
              needsAction: false,
              action: null,
            },
          },
          queuedAction: null,
        });
        return;
      }
      let alreadyResolved = false;
      try {
        await api.dismissInteraction(available.interactionId);
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 409) {
          alreadyResolved = true;
        } else {
          throw reason;
        }
      }
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      setReply("");
      if (alreadyResolved) {
        dispatch({
          type: "dismiss_already_resolved",
          interactionId: available.interactionId,
        });
      } else {
        haptic.success();
        dispatch({
          type: "submit_succeeded",
          interactionId: available.interactionId,
          action: "dismiss",
          queued: false,
        });
      }
      await load();
      if (directoryGeneration === getDirectoryGeneration()) {
        void refreshDirectory().catch(() => {});
      }
    } catch (reason) {
      if (!mounted.current || cacheGeneration !== getInboxCacheGeneration()) return;
      dispatch({ type: "submit_failed" });
      alertFailure("Couldn’t Dismiss Request", reason);
    }
  };

  const confirmDismiss = () => {
    Alert.alert("Dismiss This Request?", "The agent will see it as canceled.", [
      { text: "Keep", style: "cancel" },
      { text: "Dismiss", style: "destructive", onPress: () => void dismiss() },
    ]);
  };

  const navigation = useNotificationNavigation(
    id,
    params.navigationIds,
    (nextId) =>
      router.replace({
        pathname: "/inbox-detail",
        params: { id: nextId, navigationIds: params.navigationIds },
      }),
    signedIn && focused && !(state.kind === "loaded" && state.submitting),
  );

  if (!sessionPending && !signedIn) return <Redirect href="/" />;

  return (
    <>
      <Stack.Screen options={{ title: "Notification" }} />
      {navigation.buttons ? (
        <Stack.Toolbar placement="right">{navigation.buttons}</Stack.Toolbar>
      ) : null}
      <List key={id} reading={!wide}>
        {state.kind === "loaded" ? (
          <InboxDetailContent
            detail={state.detail}
            onDismiss={confirmDismiss}
            onReply={setReply}
            onRespond={(action) => void respond(action)}
            onRetryRefresh={() => void load()}
            refreshing={state.refreshing}
            reply={reply}
            submitted={state.submitted}
            submitting={state.submitting}
            touchHandlers={navigation.touchHandlers}
          />
        ) : state.kind === "loading" ? (
          <LoadingState />
        ) : state.kind === "not_found" ? (
          <EmptyState
            message="Return to All Activity to view delivered events."
            symbol="tray"
            title="Notification Unavailable"
          />
        ) : (
          <ErrorState
            network={state.network}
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
  submitting,
  refreshing,
  submitted,
  touchHandlers,
  onDismiss,
  onReply,
  onRespond,
  onRetryRefresh,
}: {
  detail: InboxDetailDto;
  reply: string;
  submitting: boolean;
  refreshing: boolean;
  submitted: SubmittedOutcome | null;
  touchHandlers?: NotificationTouchHandlers;
  onDismiss: () => void;
  onReply: (value: string) => void;
  onRespond: (action: "approve" | "deny" | "yes" | "no" | "reply") => void;
  onRetryRefresh: () => void;
}) {
  const { item, events } = detail;
  const occurred = formatDateTime(item.occurredAt);
  const statusValue = activityItemStateLabel(item);

  return (
    <>
      <View {...touchHandlers}>
        <View
          accessibilityLabel={spoken(item.sourceName, occurred)}
          accessible
          style={styles.source}
        >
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
      </View>
      {item.body ? <BodyText body={item.body} touchHandlers={touchHandlers} /> : null}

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

      {submitted ? (
        <SubmittedPanel
          onRetryRefresh={onRetryRefresh}
          refreshing={refreshing}
          submitted={submitted}
        />
      ) : item.action ? (
        <ActionPanel
          action={item.action}
          onDismiss={onDismiss}
          onReply={onReply}
          onRespond={onRespond}
          reply={reply}
          responding={submitting}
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
          {events.map((event) => {
            const label = event.result ?? timelineEventLabel(event.kind);
            const at = formatDateTime(event.occurredAt);
            return (
              <Cell
                accessibilityLabel={spoken(label, event.detail, at)}
                accessible
                key={event.id}
                separatorInset={metrics.rowPaddingHorizontal + 8 + space.s}
                style={styles.timelineCell}
              >
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={styles.timelineDotWrap}
                >
                  <StatusDot color="accent" size={8} />
                </View>
                <View style={styles.timelineCopy}>
                  <Text variant="subheadline" weight="600">
                    {label}
                  </Text>
                  {event.detail ? (
                    <Text color="secondaryLabel" variant="footnote">
                      {event.detail}
                    </Text>
                  ) : null}
                  <Text color="tertiaryLabel" variant="footnote">
                    {at}
                  </Text>
                </View>
              </Cell>
            );
          })}
        </Section>
      ) : null}
    </>
  );
}

function SubmittedPanel({
  submitted,
  refreshing,
  onRetryRefresh,
}: {
  submitted: SubmittedOutcome;
  refreshing: boolean;
  onRetryRefresh: () => void;
}) {
  const showRetry =
    submitted.refreshFailed || submitted.kind === "queued" || submitted.kind === "already_resolved";
  const buttonTitle =
    submitted.refreshFailed || submitted.kind === "already_resolved"
      ? "Retry Refresh"
      : "Refresh Status";
  return (
    <Section title="Response">
      <Cell style={styles.actionCell}>
        <View style={styles.outcomeLine}>
          <StatusDot
            color={
              submitted.refreshFailed || submitted.kind === "already_resolved"
                ? "warning"
                : "accent"
            }
            size={8}
          />
          <Text variant="headline">{submitted.label}</Text>
        </View>
        <Text color="secondaryLabel" variant="subheadline">
          {submitted.refreshFailed
            ? `${submitted.note} Couldn’t refresh the latest status.`
            : submitted.note}
        </Text>
        {showRetry ? (
          <Button
            busy={refreshing}
            busyTitle="Refreshing…"
            onPress={onRetryRefresh}
            spinner
            title={buttonTitle}
            variant="bordered"
          />
        ) : null}
      </Cell>
    </Section>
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
  outcomeLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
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
