import type { TeamInvitePreviewDto, TeamJoinResponse } from "@hark/contracts";
import * as Device from "expo-device";
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { ApiError, api } from "../../src/lib/api";
import { refreshDirectory, useDirectoryGeneration } from "../../src/lib/app-directory";
import { useSession } from "../../src/lib/auth";
import { haptic } from "../../src/lib/haptics";
import { PREVIEW_TEAM_ID, previewInvite } from "../../src/lib/inbox-preview";
import { backOr, leaveSheetThenPush } from "../../src/lib/navigation";
import { runGuardedMutation } from "../../src/lib/request-guard";
import {
  memberCountLabel,
  PENDING_JOIN_CODE_KEY,
  roleLabel,
  teamInvitePreviewCode,
} from "../../src/lib/teams";
import { useRequestGuard } from "../../src/lib/use-request-guard";
import { Avatar } from "../../src/ui/avatar";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../src/ui/empty-state";
import { LabeledRow, List, Row, Section } from "../../src/ui/list";
import { Text } from "../../src/ui/text";
import { colors, metrics, space } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
const AVATAR = 64;
/**
 * Short iPhones (SE, 667 pt): a smaller avatar, title and message, tighter
 * and with no space above, so the details and their footnote end above the
 * Join button at rest.
 */
const SHORT_SCREEN = 700;
const SHORT_AVATAR = 40;

type LoadFailure = { kind: "unavailable" | "network" | "other"; message?: string };

/**
 * Join a team from an invite link: who invited you, to what, and one
 * prominent Join in the sheet's bottom toolbar. Signed out, the code is saved
 * and the invite reopens right after sign-in. Wait for auth before previewing
 * because SHark requires an allowlisted session on `/api/team-invites/:code`.
 */
export default function JoinTeamSheet() {
  const { data: session, isPending } = useSession();
  const directoryGeneration = useDirectoryGeneration();
  const { code: rawCode } = useLocalSearchParams<{ code: string }>();
  const code = String(rawCode ?? "");
  const [invite, setInvite] = useState<TeamInvitePreviewDto | null>(null);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [alreadyMember, setAlreadyMember] = useState<{ id: string; name: string } | null>(null);
  const signedOut = !isPending && !session && !simulatorPreview;
  const previewCode = teamInvitePreviewCode(code, isPending, Boolean(session));
  const short = useWindowDimensions().height < SHORT_SCREEN;

  const guard = useRequestGuard(code, () => {
    setInvite(null);
    setFailure(null);
    setJoining(false);
    setJoinError(null);
    setAlreadyMember(null);
  });

  useEffect(() => {
    // Remember the invite so it reopens right after sign-in.
    if (signedOut && code) void SecureStore.setItemAsync(PENDING_JOIN_CODE_KEY, code);
  }, [signedOut, code]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: directoryGeneration retries preview when the account scope settles.
  const load = useCallback(() => {
    const read = guard.beginRead();
    const targetCode = read.target;

    if (simulatorPreview) {
      if (!read.isCurrentRead()) return;
      setInvite(previewInvite);
      setFailure(null);
      return;
    }
    if (!targetCode) {
      if (!read.isCurrentRead()) return;
      setFailure({ kind: "unavailable", message: "This invite link is incomplete." });
      return;
    }
    // SHark requires an allowlisted session for invite preview; signed out,
    // the screen redirects instead.
    if (!previewCode) return;
    void api
      .previewTeamInvite(previewCode)
      .then((result) => {
        if (!read.isCurrentRead()) return;
        setInvite(result);
        setFailure(null);
      })
      .catch((cause: unknown) => {
        if (!read.isCurrentRead()) return;
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 410)) {
          setInvite(null);
          setFailure({
            kind: "unavailable",
            message:
              "This invite has expired or was already used. Ask your teammate for a new link.",
          });
          return;
        }
        setFailure(
          isNetworkError(cause)
            ? { kind: "network" }
            : {
                kind: "other",
                message: cause instanceof Error ? cause.message : undefined,
              },
        );
      });
  }, [code, directoryGeneration, guard, previewCode]);

  useEffect(() => {
    if (!signedOut) load();
  }, [load, signedOut]);

  if (signedOut) return <Redirect href="/" />;

  /** Apps shows and highlights the team. */
  const showTeamApps = (teamId: string) => {
    void refreshDirectory().catch(() => {});
    leaveSheetThenPush({ pathname: "/apps", params: { team: teamId } });
  };

  const join = async () => {
    if (joining || !invite) return;
    const targetInvite = invite;
    const scope = guard.captureAction(code);

    await runGuardedMutation({
      scope,
      onBeforeSend: () => {
        setJoining(true);
        setJoinError(null);
      },
      send: async (): Promise<
        Pick<TeamJoinResponse, "joined"> & { team: { id: string; name: string } }
      > =>
        simulatorPreview
          ? { joined: true, team: { id: PREVIEW_TEAM_ID, name: targetInvite.teamName } }
          : await api.acceptTeamInvite(scope.target),
      onSharedSuccess: (result) => {
        if (result.joined) {
          void refreshDirectory().catch(() => {});
        }
      },
      onScreenSuccess: (result) => {
        guard.invalidateReads();
        if (!result.joined) {
          // The server leaves the invite unused when you're already a member.
          setAlreadyMember(result.team);
          return;
        }
        haptic.success();
        leaveSheetThenPush({ pathname: "/apps", params: { team: result.team.id } });
      },
      onScreenError: (cause) => {
        haptic.error();
        setJoinError(cause instanceof Error ? cause.message : "Couldn’t join this team.");
      },
      onFinallyScreen: () => setJoining(false),
    });
  };

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          accessibilityLabel="Close"
          icon="xmark"
          onPress={() => backOr("/inbox")}
        />
      </Stack.Toolbar>
      <List reading>
        {!invite ? (
          failure?.kind === "unavailable" ? (
            <EmptyState message={failure.message} symbol="link" title="Invite Unavailable" />
          ) : failure ? (
            <ErrorState
              network={failure.kind === "network"}
              onRetry={() => {
                setFailure(null);
                load();
              }}
              title="Couldn’t Load Invite"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            <View style={[styles.hero, short && styles.heroShort]}>
              <Avatar name={invite.teamName} size={short ? SHORT_AVATAR : AVATAR} />
              <Text accessibilityRole="header" align="center" variant={short ? "title2" : "title1"}>
                {`Join ${invite.teamName} on SHark`}
              </Text>
              <Text align="center" color="secondaryLabel" variant={short ? "subheadline" : "body"}>
                {`${invite.invitedBy} invited you. You’ll see ${invite.teamName}’s apps in SHark and can be added to its on-call rotations.`}
              </Text>
            </View>
            <Section
              footer="Each team app still asks before signing you in, and you choose what it sees."
              title="Details"
            >
              <LabeledRow label="Team" value={invite.teamName} />
              <LabeledRow label="Invited By" value={invite.invitedBy} />
              <LabeledRow label="Role" value={roleLabel(invite.role)} />
              <LabeledRow label="Members" value={memberCountLabel(invite.memberCount)} />
            </Section>
            {alreadyMember ? (
              <Section>
                <Row
                  subtitle="Nothing changed, and the invite still works for someone else."
                  symbol="checkmark.circle.fill"
                  symbolColor="accent"
                  title={`You’re already on ${alreadyMember.name}`}
                />
              </Section>
            ) : null}
            {joinError ? (
              <Text
                accessibilityLiveRegion="polite"
                color="danger"
                style={styles.error}
                variant="footnote"
              >
                {joinError}
              </Text>
            ) : null}
          </>
        )}
      </List>
      {invite ? (
        <Stack.Toolbar placement="bottom">
          <Stack.Toolbar.Spacer />
          {alreadyMember ? (
            <Stack.Toolbar.Button
              accessibilityHint={`Shows ${alreadyMember.name}’s apps`}
              onPress={() => showTeamApps(alreadyMember.id)}
              tintColor={colors.prominentAccent}
              variant="prominent"
            >
              Show Apps
            </Stack.Toolbar.Button>
          ) : (
            <Stack.Toolbar.Button
              accessibilityHint={`Adds you to ${invite.teamName}`}
              disabled={joining}
              onPress={() => void join()}
              tintColor={colors.prominentAccent}
              variant="prominent"
            >
              {joining ? "Joining…" : `Join ${invite.teamName}`}
            </Stack.Toolbar.Button>
          )}
          <Stack.Toolbar.Spacer />
        </Stack.Toolbar>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  hero: {
    alignItems: "center",
    gap: space.s,
    marginTop: space.l,
    paddingHorizontal: metrics.rowPaddingHorizontal,
  },
  heroShort: {
    gap: space.xxs,
    marginTop: 0,
  },
  error: {
    marginTop: space.s,
    paddingHorizontal: metrics.rowPaddingHorizontal,
  },
});
