import type { TeamInvitePreviewDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Redirect, Stack, useLocalSearchParams } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { MetaRow, PersonAvatar, PrimaryButton, ui } from "../../src/components/screen-parts";
import { ApiError, api } from "../../src/lib/api";
import { useSession } from "../../src/lib/auth";
import { PREVIEW_TEAM_ID, previewInvite } from "../../src/lib/inbox-preview";
import { backOr, leaveSheetThenPush } from "../../src/lib/navigation";
import {
  memberCountLabel,
  PENDING_JOIN_CODE_KEY,
  roleLabel,
  teamInvitePreviewCode,
} from "../../src/lib/teams";
import { colors } from "../../src/lib/theme";

export default function JoinTeamScreen() {
  const { data: session, isPending } = useSession();
  const { code: rawCode } = useLocalSearchParams<{ code: string }>();
  const code = String(rawCode ?? "");
  const simulatorPreview = __DEV__ && !Device.isDevice;
  const [invite, setInvite] = useState<TeamInvitePreviewDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const signedOut = !isPending && !session && !simulatorPreview;
  const previewCode = teamInvitePreviewCode(code, isPending, Boolean(session));

  useEffect(() => {
    // Remember the invite so it reopens right after sign-in.
    if (signedOut && code) void SecureStore.setItemAsync(PENDING_JOIN_CODE_KEY, code);
  }, [signedOut, code]);

  useEffect(() => {
    if (simulatorPreview) {
      setInvite(previewInvite);
      return;
    }
    if (!code) {
      setLoadError("This invite link is incomplete.");
      return;
    }
    // The preview needs a session; signed out, the screen redirects instead.
    if (!previewCode) return;
    void api
      .previewTeamInvite(previewCode)
      .then(setInvite)
      .catch((cause: unknown) =>
        setLoadError(
          cause instanceof ApiError && (cause.status === 404 || cause.status === 410)
            ? "This invite has expired or was already used. Ask your teammate for a new link."
            : cause instanceof Error
              ? cause.message
              : "Couldn’t load this invite.",
        ),
      );
  }, [code, previewCode, simulatorPreview]);

  if (signedOut) return <Redirect href="/" />;

  const close = () => backOr("/inbox");

  const join = async () => {
    if (joining) return;
    setJoining(true);
    setJoinError(null);
    try {
      const teamId = simulatorPreview
        ? PREVIEW_TEAM_ID
        : (await api.acceptTeamInvite(code)).team.id;
      leaveSheetThenPush({ pathname: "/apps", params: { team: teamId } });
    } catch (cause) {
      setJoinError(cause instanceof Error ? cause.message : "Couldn’t join this team.");
    } finally {
      setJoining(false);
    }
  };

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button accessibilityLabel="Close" icon="xmark" onPress={close} />
      </Stack.Toolbar>
      {!invite ? (
        loadError ? (
          <ScrollView contentInsetAdjustmentBehavior="automatic" style={ui.container}>
            <View style={{ paddingHorizontal: 24, gap: 16 }}>
              <Text style={ui.title}>Invite unavailable</Text>
              <Text style={ui.muted}>{loadError}</Text>
            </View>
          </ScrollView>
        ) : (
          <ScrollView contentInsetAdjustmentBehavior="automatic" style={ui.container}>
            <ActivityIndicator color={colors.accent} style={ui.loading} />
          </ScrollView>
        )
      ) : (
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "space-between",
            paddingHorizontal: 24,
            paddingBottom: 32,
          }}
          contentInsetAdjustmentBehavior="automatic"
          style={ui.container}
        >
          <View>
            <View style={{ alignItems: "flex-start", gap: 16, paddingTop: 16 }}>
              <PersonAvatar name={invite.teamName} size={60} />
              <Text style={[ui.title, { fontSize: 26, lineHeight: 32 }]}>
                Join {invite.teamName} on SHark
              </Text>
              <Text style={ui.body}>
                {invite.invitedBy} invited you. You’ll see {invite.teamName}’s apps on your home
                screen and can be added to its on-call rotations.
              </Text>
            </View>
            <View style={ui.metaBlock}>
              <MetaRow label="Team" value={invite.teamName} />
              <MetaRow label="Invited by" value={invite.invitedBy} />
              <MetaRow label="Role" value={roleLabel(invite.role)} />
              <MetaRow label="Members" value={memberCountLabel(invite.memberCount)} />
            </View>
            <Text style={[ui.muted, { marginTop: 12 }]}>
              Each team app still asks before signing you in, and you choose what it sees.
            </Text>
            {joinError ? (
              <Text
                accessibilityLiveRegion="polite"
                style={[ui.muted, { color: colors.danger, marginTop: 12 }]}
              >
                {joinError}
              </Text>
            ) : null}
          </View>
          <View style={{ gap: 4, paddingBottom: 12 }}>
            <PrimaryButton
              accessibilityHint={`Adds you to ${invite.teamName}`}
              busy={joining}
              label={`Join ${invite.teamName}`}
              onPress={() => void join()}
            />
            <Pressable
              accessibilityLabel="Not now"
              accessibilityRole="button"
              onPress={close}
              style={{ minHeight: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={ui.secondaryButtonText}>Not now</Text>
            </Pressable>
          </View>
        </ScrollView>
      )}
    </>
  );
}
