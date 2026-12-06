import { Redirect, Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import {
  type NavigationAction,
  useHeaderHeight,
  usePreventRemove,
  useRoute,
} from "expo-router/react-navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActionSheetIOS,
  Alert,
  findNodeHandle,
  StyleSheet,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { projectNameFor } from "../../src/components/inbox/format";
import { api } from "../../src/lib/api";
import { useSession } from "../../src/lib/auth";
import { alertFailure, haptic } from "../../src/lib/haptics";
import {
  answerFailure,
  type CachedInteraction,
  cachedInteraction,
  getInboxCacheGeneration,
  markInteractionHandled,
  markInteractionQueued,
  outcomesOf,
  rememberInteraction,
  replyDraft,
  saveReplyDraft,
  sendAnswer,
  settleRequests,
} from "../../src/lib/inbox-cache";
import { isSimulatorPreview, previewPending, previewProjects } from "../../src/lib/inbox-preview";
import { useLayout } from "../../src/lib/layout";
import { setLeaveGuard } from "../../src/lib/navigation";
import { createReplyDraftGuardController } from "../../src/lib/reply-draft-guard";
import { SourceAvatar } from "../../src/ui/avatar";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../src/ui/empty-state";
import { List, useStackedRows } from "../../src/ui/list";
import { Text } from "../../src/ui/text";
import { colors, paletteForScheme, space, typography } from "../../src/ui/tokens";

const SHEET_HEADER_HEIGHT = { compact: 70, regular: 64 } as const;
const CANCEL_FRAME = { left: 16, top: 12, width: 44, height: 44 } as const;

/** The request: from the Inbox's cache, else loaded here (a reply link). */
type Loaded = CachedInteraction | "loading" | "missing" | "network" | "failed";

/** Why a reply wasn't sent when the request had already closed. */
const CLOSED_MESSAGES = {
  answeredElsewhere: "It was already answered on another device.",
  expired: "It expired before your reply arrived.",
  withdrawn: "It was withdrawn before your reply arrived.",
  gone: "It’s no longer waiting for an answer.",
} as const;

/**
 * Reply to a request: a form sheet at half height opened from the Inbox.
 * Requires an active session before reading cached interactions or drafts, and
 * synchronizes in-flight sends with `LeaveGuard` so the sheet closes at most once.
 */
export default function ReplySheet() {
  const { data: session, isPending } = useSession();
  const signedIn = Boolean(session || isSimulatorPreview);
  const router = useRouter();
  const { regular } = useLayout();
  const colorScheme = useColorScheme();
  const activePalette = paletteForScheme(colorScheme);
  const headerHeight = Math.max(
    useHeaderHeight(),
    SHEET_HEADER_HEIGHT[regular ? "regular" : "compact"],
  );
  const stacked = useStackedRows();
  const navigation = useNavigation();
  const { id } = useLocalSearchParams<{ id: string }>();
  const requestId = String(id);
  const [loaded, setLoaded] = useState<Loaded>(() =>
    signedIn ? (cachedInteraction(requestId) ?? "loading") : "loading",
  );
  const cached = signedIn && typeof loaded !== "string" ? loaded : null;

  useEffect(() => {
    if (!signedIn) {
      setLoaded("loading");
      return;
    }
    const existing = cachedInteraction(requestId);
    if (existing) {
      setLoaded(existing);
      return;
    }
    if (loaded !== "loading") return;
    if (isSimulatorPreview) {
      const interaction = previewPending.find((item) => item.id === requestId);
      if (!interaction) {
        setLoaded("missing");
        return;
      }
      rememberInteraction(interaction, projectNameFor(interaction, previewProjects.projects));
      setLoaded(cachedInteraction(requestId) ?? "missing");
      return;
    }
    const generation = getInboxCacheGeneration();
    let current = true;
    void Promise.all([
      api.listPendingInteractions(),
      api.listInboxProjects().catch(() => null),
    ]).then(
      ([{ interactions }, projects]) => {
        if (!current || generation !== getInboxCacheGeneration()) return;
        const interaction = interactions.find((item) => item.id === requestId);
        if (!interaction) return setLoaded("missing");
        rememberInteraction(interaction, projectNameFor(interaction, projects?.projects ?? []));
        setLoaded(cachedInteraction(requestId) ?? "missing");
      },
      (error: unknown) => {
        if (!current || generation !== getInboxCacheGeneration()) return;
        setLoaded(isNetworkError(error) ? "network" : "failed");
      },
    );
    return () => {
      current = false;
    };
  }, [loaded, requestId, signedIn]);

  const [text, setText] = useState(() => (signedIn ? replyDraft(requestId) : ""));
  useEffect(() => {
    setText(signedIn ? replyDraft(requestId) : "");
  }, [requestId, signedIn]);

  const [sending, setSending] = useState(false);
  const response = text.trim();
  const busy = useRef(false);
  const hasDraft = Boolean(cached && response);
  const route = useRoute();
  const anchor = useRef<View>(null);

  const guardController = useMemo(
    () =>
      createReplyDraftGuardController({
        showPrompt: (onChoose) => {
          ActionSheetIOS.showActionSheetWithOptions(
            {
              options: ["Delete Draft", "Save Draft", "Keep Editing"],
              destructiveButtonIndex: 0,
              cancelButtonIndex: 2,
              anchor: findNodeHandle(anchor.current) ?? undefined,
            },
            (index) => onChoose(index === 0 ? "delete" : index === 1 ? "save" : "keep"),
          );
        },
        dismissPrompt: () => ActionSheetIOS.dismissActionSheet(),
        clearDraft: () => saveReplyDraft(requestId, ""),
        close: () => navigation.goBack(),
        dispatch: (action) => navigation.dispatch(action as NavigationAction),
        isFocused: () => navigation.isFocused(),
      }),
    [navigation, requestId],
  );

  usePreventRemove(hasDraft, ({ data }) => {
    guardController.handlePreventRemove(data.action);
  });

  useEffect(() => {
    if (!hasDraft) return;
    return setLeaveGuard(route.key, guardController.leaveGuard);
  }, [guardController, hasDraft, route.key]);

  if (!isPending && !signedIn) return <Redirect href="/" />;

  const edit = (value: string) => {
    setText(value);
    if (signedIn) saveReplyDraft(requestId, value);
  };

  const send = () => {
    if (!cached || !signedIn || busy.current || !response) return;
    const generation = getInboxCacheGeneration();
    busy.current = true;
    setSending(true);
    const task = (async () => {
      try {
        const { interaction } = cached;
        const sent = isSimulatorPreview
          ? "sent"
          : await sendAnswer(interaction, { action: "reply", response });
        if (generation !== getInboxCacheGeneration()) return;
        if (sent === "taken") {
          const [closed] = await outcomesOf([interaction], Date.now());
          if (generation !== getInboxCacheGeneration()) return;
          if (closed) settleRequests([closed], generation);
          haptic.warning();
          saveReplyDraft(requestId, "");
          guardController.markLeaving();
          Alert.alert(
            "Reply Not Sent",
            CLOSED_MESSAGES[
              closed?.outcome.kind === "answered" || closed?.outcome.kind === "queued"
                ? "gone"
                : (closed?.outcome.kind ?? "gone")
            ],
            [{ text: "OK", onPress: () => guardController.closeAfterSend() }],
          );
          return;
        }
        if (sent === "offline" || sent === "slow") {
          haptic.warning();
          markInteractionQueued(interaction, "reply", sent, {
            responseText: response,
            expectedGeneration: generation,
          });
          AccessibilityInfo.announceForAccessibility(
            sent === "offline"
              ? "Reply will send when you’re back online"
              : "Reply will send when the connection responds",
          );
        } else {
          haptic.success();
          markInteractionHandled(interaction, "reply", generation);
        }
        guardController.closeAfterSend();
      } catch (error) {
        if (generation !== getInboxCacheGeneration()) return;
        alertFailure("Couldn’t Send Reply", answerFailure(error));
        busy.current = false;
        setSending(false);
      }
    })();
    void guardController.trackSend(task);
  };

  return (
    <>
      <Stack.Screen options={{ title: "Reply" }} />
      <Stack.Toolbar placement="left">
        {hasDraft ? (
          <Stack.Toolbar.Menu accessibilityLabel="Cancel" icon="xmark">
            <Stack.Toolbar.MenuAction
              destructive
              icon="trash"
              onPress={() => guardController.leave("delete")}
            >
              Delete Draft
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction
              icon="tray.and.arrow.down"
              onPress={() => guardController.leave("save")}
            >
              Save Draft
            </Stack.Toolbar.MenuAction>
          </Stack.Toolbar.Menu>
        ) : (
          <Stack.Toolbar.Button
            accessibilityLabel="Cancel"
            icon="xmark"
            onPress={() => router.back()}
          />
        )}
      </Stack.Toolbar>
      {cached ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            accessibilityLabel={sending ? "Sending Reply" : "Send Reply"}
            disabled={!response || sending}
            icon="arrow.up"
            onPress={send}
            tintColor={colors.prominentAccent}
            variant="prominent"
          />
        </Stack.Toolbar>
      ) : null}
      <List
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingTop: headerHeight + space.m }}
        contentInsetAdjustmentBehavior="never"
        scrollIndicatorInsets={{ top: headerHeight }}
      >
        {loaded === "loading" ? (
          <LoadingState />
        ) : loaded === "network" || loaded === "failed" ? (
          <ErrorState
            network={loaded === "network"}
            onRetry={() => setLoaded("loading")}
            title="Couldn’t Load Request"
          />
        ) : cached ? (
          <>
            <View accessible style={styles.context}>
              <View style={styles.source}>
                <SourceAvatar
                  name={cached.interaction.sourceName}
                  size={24}
                  url={cached.interaction.sourceImageUrl}
                />
                <Text
                  color="secondaryLabel"
                  numberOfLines={stacked ? undefined : 1}
                  style={styles.flex}
                  variant="footnote"
                >
                  <Text color="secondaryLabel" variant="footnote" weight="600">
                    {cached.interaction.sourceName}
                  </Text>
                  {cached.projectName ? ` · ${cached.projectName}` : ""}
                </Text>
              </View>
              <Text variant="headline">{cached.interaction.title}</Text>
              <Text color="secondaryLabel" variant="subheadline">
                {cached.interaction.prompt}
              </Text>
            </View>
            <TextInput
              accessibilityLabel="Reply"
              autoFocus
              editable={!sending}
              multiline
              onChangeText={edit}
              placeholder="Write a reply"
              placeholderTextColor={colors.placeholder}
              scrollEnabled={false}
              selectionColor={activePalette.accent}
              style={styles.input}
              value={text}
            />
          </>
        ) : (
          <EmptyState
            message="It was answered or it expired."
            symbol="arrowshape.turn.up.left"
            title="Request Unavailable"
          />
        )}
        <View collapsable={false} pointerEvents="none" ref={anchor} style={styles.cancelAnchor} />
      </List>
    </>
  );
}

const styles = StyleSheet.create({
  cancelAnchor: {
    position: "absolute",
    ...CANCEL_FRAME,
  },
  context: {
    gap: space.xxs,
  },
  source: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    marginBottom: space.xxs,
  },
  flex: {
    flex: 1,
  },
  input: {
    minHeight: 120,
    marginTop: space.m,
    padding: 0,
    color: colors.label,
    fontSize: typography.body.fontSize,
    lineHeight: typography.body.lineHeight,
    textAlignVertical: "top",
  },
});
