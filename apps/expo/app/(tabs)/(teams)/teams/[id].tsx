import { Button as MenuButton } from "@expo/ui/swift-ui";
import type {
  OncallGroupDto,
  OncallPageDto,
  TeamDto,
  TeamInviteDto,
  TeamMemberDto,
  TeamRole,
} from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Share, StyleSheet, View } from "react-native";
import { FactLine } from "../../../../src/components/teams/fact-line";
import { InviteRow } from "../../../../src/components/teams/invite-row";
import { type MemberAction, MemberRow } from "../../../../src/components/teams/member-row";
import { RowMenu } from "../../../../src/components/teams/row-menu";
import { ApiError, api } from "../../../../src/lib/api";
import { refreshDirectory, useDirectoryGeneration } from "../../../../src/lib/app-directory";
import { useSession } from "../../../../src/lib/auth";
import { formatUpcoming } from "../../../../src/lib/dates";
import { alertFailure, haptic } from "../../../../src/lib/haptics";
import {
  previewOncallGroups,
  previewPages,
  previewTeamInvites,
  previewTeamMembers,
  previewTeams,
  previewViewer,
} from "../../../../src/lib/inbox-preview";
import { backOr } from "../../../../src/lib/navigation";
import { runGuardedMutation } from "../../../../src/lib/request-guard";
import {
  applyMemberRoleChange,
  applyRevokedInvite,
  canManageTeam,
  isUnsupportedRoute,
  oncallGroupAccessibilityLabel,
  type ResourceLoadState,
  roleLabel,
  seatsLabel,
  unbroken,
} from "../../../../src/lib/teams";
import { useRequestGuard } from "../../../../src/lib/use-request-guard";
import { spoken } from "../../../../src/ui/a11y";
import { Avatar } from "../../../../src/ui/avatar";
import {
  EmptyState,
  ErrorState,
  isNetworkError,
  LoadingState,
} from "../../../../src/ui/empty-state";
import {
  ActionRow,
  List,
  Row,
  Section,
  useLargeText,
  useStackedRows,
} from "../../../../src/ui/list";
import { animateListChange } from "../../../../src/ui/motion";
import { Text } from "../../../../src/ui/text";
import { colors, metrics, radius, space } from "../../../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
const AVATAR = 60;
const CAPSULE = 22;

type LoadFailure = "network" | "other" | "missing";

/** "Alex Kim until Thu at 5:00 AM" or "Nobody on call". */
function groupSummary(group: OncallGroupDto, viewerId: string | undefined, wrap: boolean): string {
  if (!group.current) return "Nobody on call";
  const who = group.current.person.userId === viewerId ? "You" : group.current.person.name;
  const until = `until ${formatUpcoming(group.current.endsAt)}`;
  return `${who} ${wrap ? until : unbroken(until)}`;
}

/**
 * "Alex Kim until Thu at 5:00 AM" or "Nobody on call". At accessibility sizes
 * the open-page count goes on its own line instead of squeezing the name
 * beside a capsule.
 */
function groupSubtitle(
  group: OncallGroupDto,
  viewerId: string | undefined,
  stacked: boolean,
  wrap: boolean,
) {
  const summary = groupSummary(group, viewerId, wrap);
  const open = stacked && group.openPageCount > 0 ? `\n${group.openPageCount} open` : "";
  return `${summary}${open}`;
}

/** "Owner", "5 seats", "Team plan": one line, or one fact per line at AX sizes. */
function identityFacts(team: TeamDto): string[] {
  return [
    roleLabel(team.role),
    seatsLabel(team.seats),
    ...(team.plan === "team" ? ["Team plan"] : []),
  ];
}

/**
 * A team: who is in it, who is invited, its on-call groups, and what you can
 * do as its owner, admin or member. Admins rename it from the header; inviting
 * and managing members are native menus. Every load and mutation guards
 * against stale or cross-account responses.
 */
export default function TeamScreen() {
  const { data: session } = useSession();
  const directoryGeneration = useDirectoryGeneration();
  const router = useRouter();
  const stacked = useStackedRows();
  const largeText = useLargeText();
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = String(rawId);
  const viewerId = simulatorPreview ? previewViewer.userId : session?.user.id;
  const [team, setTeam] = useState<TeamDto | null>(null);
  const [members, setMembers] = useState<TeamMemberDto[]>([]);
  const [invites, setInvites] = useState<TeamInviteDto[]>([]);
  const [groups, setGroups] = useState<OncallGroupDto[] | null>(null);
  const [groupsState, setGroupsState] = useState<ResourceLoadState>("loading");
  const [openPages, setOpenPages] = useState<OncallPageDto[]>([]);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [inviting, setInviting] = useState(false);

  const guard = useRequestGuard(id, () => {
    setTeam(null);
    setMembers([]);
    setInvites([]);
    setGroups(null);
    setGroupsState("loading");
    setOpenPages([]);
    setFailure(null);
    setInviting(false);
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: id and directoryGeneration trigger reloads when target or account scope changes.
  const load = useCallback(async () => {
    const read = guard.beginRead();
    const targetId = read.target;

    if (simulatorPreview) {
      const preview = previewTeams.find((item) => item.id === targetId);
      if (!read.isCurrentRead()) return;
      if (!preview) {
        setTeam(null);
        setMembers([]);
        setInvites([]);
        setGroups(null);
        setGroupsState("ok");
        setOpenPages([]);
        setFailure("missing");
        return;
      }
      setTeam(preview);
      const isAcme = preview.id === previewTeams[0]?.id;
      setMembers(
        isAcme
          ? previewTeamMembers
          : [{ ...previewTeamMembers[0], role: "owner" } as TeamMemberDto],
      );
      setInvites(isAcme ? previewTeamInvites.filter((invite) => !invite.revokedAt) : []);
      setGroups(isAcme ? previewOncallGroups : []);
      setGroupsState("ok");
      setOpenPages(previewPages.filter((page) => page.teamId === preview.id));
      setFailure(null);
      return;
    }
    try {
      const result = await api.getTeam(targetId);
      if (!read.isCurrentRead()) return;
      const [inviteResult, groupOutcome, pageResult] = await Promise.all([
        canManageTeam(result.team.role)
          ? api.listTeamInvites(targetId).catch(() => null)
          : Promise.resolve(null),
        api.listOncallGroups(targetId).then(
          (value) => ({ state: "ok" as const, groups: value.groups }),
          (error: unknown) => ({
            state: isUnsupportedRoute(error) ? ("unsupported" as const) : ("failed" as const),
            groups: null,
          }),
        ),
        // Which groups have a page nobody has acknowledged yet.
        api.listTeamPages(targetId, { status: "open" }).catch(() => null),
      ]);
      if (!read.isCurrentRead()) return;
      setTeam(result.team);
      setMembers(result.members);
      setInvites(inviteResult?.invites ?? []);
      setGroupsState(groupOutcome.state);
      if (groupOutcome.state === "ok") {
        setGroups(groupOutcome.groups);
      } else if (groupOutcome.state === "unsupported") {
        setGroups(null);
      }
      if (pageResult) {
        setOpenPages(pageResult.pages);
      }
      setFailure(null);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        if (read.isSameAccount()) {
          void refreshDirectory().catch(() => {});
        }
        if (read.isCurrentRead()) {
          setTeam(null);
          setMembers([]);
          setInvites([]);
          setGroups(null);
          setGroupsState("ok");
          setOpenPages([]);
          setFailure("missing");
        }
        return;
      }
      if (!read.isCurrentRead()) return;
      setFailure(isNetworkError(cause) ? "network" : "other");
    }
  }, [directoryGeneration, guard, id]);

  // Back from On Call or the share sheet: show what changed meanwhile.
  useFocusEffect(
    useCallback(() => {
      void load();
      void refreshDirectory().catch(() => {});
    }, [load]),
  );

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([load(), refreshDirectory().catch(() => {})]);
    if (guard.isMounted()) setRefreshing(false);
  };

  const needsResponder = (groupId: string) =>
    openPages.some((page) => page.groupId === groupId && page.status === "triggered");
  const admin = canManageTeam(team?.role);
  const owner = team?.role === "owner";
  const pendingInvites = invites.filter(
    (invite) =>
      !invite.acceptedAt && !invite.revokedAt && Date.parse(invite.expiresAt) > Date.now(),
  );

  const invite = (role: "member" | "admin") => {
    if (!team || inviting) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);

    void runGuardedMutation({
      scope,
      onBeforeSend: () => setInviting(true),
      send: async () =>
        simulatorPreview
          ? {
              url: "https://shark.shuv.dev/join/preview-invite-code",
              invite: {
                ...(previewTeamInvites[0] as TeamInviteDto),
                id: `inv_preview${Date.now().toString(36)}`,
                email: null,
                role,
                createdAt: new Date().toISOString(),
              },
            }
          : await api.createTeamInvite(targetTeam.id, { role }),
      onScreenSuccess: async (result) => {
        guard.invalidateReads();
        haptic.success();
        animateListChange();
        setInvites((current) => [result.invite, ...current]);
        setInviting(false);
        await Share.share({
          message: `Join ${targetTeam.name} on SHark: ${result.url}`,
          url: result.url,
        });
      },
      onScreenError: (cause) => alertFailure("Couldn’t Create Invite", cause),
      onFinallyScreen: () => setInviting(false),
    });
  };

  const revokeInvite = (item: TeamInviteDto) => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    Alert.alert("Revoke Invite?", "The link stops working right away.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Revoke",
        style: "destructive",
        onPress: () => {
          if (!scope.isCurrentScreen()) return;
          animateListChange();
          setInvites((current) => applyRevokedInvite(current, item.id));
          if (simulatorPreview) return;
          void runGuardedMutation({
            scope,
            send: () => api.revokeTeamInvite(targetTeam.id, item.id),
            onScreenSuccess: () => {
              guard.invalidateReads();
              setInvites((current) => applyRevokedInvite(current, item.id));
              void load();
            },
            onScreenError: (cause) => {
              alertFailure("Couldn’t Revoke Invite", cause);
              void load();
            },
          });
        },
      },
    ]);
  };

  const changeRole = (member: TeamMemberDto, role: TeamRole) => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    setMembers((current) => applyMemberRoleChange(current, member.userId, role));
    if (simulatorPreview) return;
    void runGuardedMutation({
      scope,
      send: () => api.updateTeamMember(targetTeam.id, member.userId, role),
      onSharedSuccess: () => {
        void refreshDirectory().catch(() => {});
      },
      onScreenSuccess: () => {
        guard.invalidateReads();
        setMembers((current) => applyMemberRoleChange(current, member.userId, role));
        void load();
      },
      onScreenError: (cause) => {
        alertFailure("Couldn’t Change Role", cause);
        void load();
      },
    });
  };

  const removeMember = (member: TeamMemberDto) => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    Alert.alert(
      `Remove ${member.name}?`,
      `They lose access to ${targetTeam.name}’s apps and on-call groups.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            if (!scope.isCurrentScreen()) return;
            animateListChange();
            setMembers((current) => current.filter((entry) => entry.userId !== member.userId));
            if (simulatorPreview) return;
            void runGuardedMutation({
              scope,
              send: () => api.removeTeamMember(targetTeam.id, member.userId),
              onSharedSuccess: () => {
                void refreshDirectory().catch(() => {});
              },
              onScreenSuccess: () => {
                guard.invalidateReads();
                void load();
              },
              onScreenError: (cause) => {
                alertFailure("Couldn’t Remove Member", cause);
                void load();
              },
            });
          },
        },
      ],
    );
  };

  /** A member's menu: change their role, or remove them (confirmed first). */
  const memberActions = (member: TeamMemberDto): MemberAction[] => {
    const actions: MemberAction[] = [];
    if (member.role === "member") {
      actions.push({
        label: "Make Admin",
        icon: "person.badge.key",
        run: () => changeRole(member, "admin"),
      });
    } else if (member.role === "admin") {
      actions.push({
        label: "Make Member",
        icon: "person",
        run: () => changeRole(member, "member"),
      });
    }
    actions.push({
      label: "Remove from Team",
      icon: "person.badge.minus",
      destructive: true,
      run: () => removeMember(member),
    });
    return actions;
  };

  const rename = () => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    Alert.prompt(
      "Rename Team",
      undefined,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Save",
          onPress: (value?: string) => {
            if (!scope.isCurrentScreen()) return;
            const name = value?.trim();
            if (!name || name === targetTeam.name) return;
            setTeam({ ...targetTeam, name });
            if (simulatorPreview) return;
            void runGuardedMutation({
              scope,
              send: () => api.renameTeam(targetTeam.id, name),
              onSharedSuccess: () => {
                void refreshDirectory().catch(() => {});
              },
              onScreenSuccess: (result) => {
                guard.invalidateReads();
                setTeam(result.team);
              },
              onScreenError: (cause) => {
                alertFailure("Couldn’t Rename Team", cause);
                setTeam(targetTeam);
              },
            });
          },
        },
      ],
      "plain-text",
      targetTeam.name,
    );
  };

  const leave = () => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    Alert.alert(
      `Leave ${targetTeam.name}?`,
      "Its apps disappear from your Apps tab and you’re taken off its on-call rotations.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Leave Team",
          style: "destructive",
          onPress: () => {
            if (!scope.isCurrentScreen()) return;
            if (simulatorPreview) return router.back();
            void runGuardedMutation({
              scope,
              send: () => api.leaveTeam(targetTeam.id),
              onSharedSuccess: () => {
                void refreshDirectory().catch(() => {});
              },
              onScreenSuccess: () => {
                guard.invalidateReads();
                backOr("/teams");
              },
              onScreenError: (cause) => alertFailure("Couldn’t Leave Team", cause),
            });
          },
        },
      ],
    );
  };

  const deleteTeam = () => {
    if (!team) return;
    const targetTeam = team;
    const scope = guard.captureAction(targetTeam.id);
    Alert.alert(
      `Delete ${targetTeam.name}?`,
      "Its apps, on-call groups and pages are deleted for everyone. This can’t be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete Team",
          style: "destructive",
          onPress: () => {
            if (!scope.isCurrentScreen()) return;
            if (simulatorPreview) return router.back();
            void runGuardedMutation({
              scope,
              send: () => api.deleteTeam(targetTeam.id),
              onSharedSuccess: () => {
                void refreshDirectory().catch(() => {});
              },
              onScreenSuccess: () => {
                guard.invalidateReads();
                backOr("/teams");
              },
              onScreenError: (cause) => alertFailure("Couldn’t Delete Team", cause),
            });
          },
        },
      ],
    );
  };

  return (
    <>
      <Stack.Screen options={{ title: "" }} />
      {admin ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button accessibilityLabel="Rename Team" icon="pencil" onPress={rename} />
        </Stack.Toolbar>
      ) : null}
      <List
        onRefresh={team || failure ? () => void onRefresh() : undefined}
        refreshing={refreshing}
      >
        {!team ? (
          failure === "missing" ? (
            <EmptyState
              message="It was deleted or you’re no longer a member."
              symbol="person.2"
              title="Team Unavailable"
            />
          ) : failure ? (
            <ErrorState
              network={failure === "network"}
              onRetry={() => {
                setFailure(null);
                void load();
              }}
              title="Couldn’t Load Team"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            <View
              accessibilityLabel={spoken(team.name, ...identityFacts(team))}
              accessibilityRole="header"
              accessible
              style={[styles.identity, stacked && styles.identityStacked]}
            >
              <Avatar name={team.name} size={AVATAR} />
              <View style={styles.identityCopy}>
                <Text variant="title3">{team.name}</Text>
                <FactLine facts={identityFacts(team)} />
              </View>
            </View>

            {admin ? (
              <Section
                footer={"You’ll get a link to send. It works once and expires in 7\u00A0days."}
              >
                <RowMenu
                  anchor="leading"
                  disabled={inviting}
                  hint="Creates a join link and opens the share sheet"
                  label={inviting ? "Creating Link…" : "Invite People…"}
                  menu={
                    <>
                      <MenuButton
                        label="Invite as Member"
                        onPress={() => invite("member")}
                        systemImage="person.badge.plus"
                      />
                      <MenuButton
                        label="Invite as Admin"
                        onPress={() => invite("admin")}
                        systemImage="person.badge.key"
                      />
                    </>
                  }
                >
                  <ActionRow
                    disabled={inviting}
                    symbol="person.badge.plus"
                    title={inviting ? "Creating Link…" : "Invite People…"}
                  />
                </RowMenu>
              </Section>
            ) : null}

            {groupsState === "failed" && !groups ? (
              <Section prominent title="On Call">
                <Row
                  accessibilityHint="Retries loading on-call groups"
                  onPress={() => void load()}
                  subtitle="Tap to try again."
                  symbol="exclamationmark.triangle"
                  symbolColor="secondaryLabel"
                  title="Couldn’t Load On Call"
                />
              </Section>
            ) : groups && groups.length > 0 ? (
              <Section prominent title="On Call">
                {groups.map((group) => (
                  <Row
                    accessibilityHint="Shows shifts, rotations and open pages"
                    accessibilityLabel={oncallGroupAccessibilityLabel(
                      group.name,
                      groupSummary(group, viewerId, false),
                      group.openPageCount,
                    )}
                    chevron
                    key={group.id}
                    onPress={() =>
                      router.push({
                        pathname: "/oncall",
                        params: { team: team.id, name: team.name },
                      })
                    }
                    subtitle={groupSubtitle(group, viewerId, stacked, stacked || largeText)}
                    subtitleLines={largeText ? 4 : 2}
                    symbol="bell"
                    title={group.name}
                    trailing={
                      group.openPageCount > 0 && !stacked ? (
                        <View
                          accessibilityElementsHidden
                          importantForAccessibility="no-hide-descendants"
                          style={[
                            styles.openCapsule,
                            needsResponder(group.id) ? styles.openCapsuleUrgent : null,
                          ]}
                        >
                          <Text
                            color={needsResponder(group.id) ? "dangerOnSoft" : "accentPressed"}
                            maxFontSizeMultiplier={1.3}
                            tabular
                            variant="caption1"
                            weight="600"
                          >
                            {`${group.openPageCount} open`}
                          </Text>
                        </View>
                      ) : null
                    }
                  />
                ))}
              </Section>
            ) : null}

            <Section detail={String(members.length)} prominent title="Members">
              {members.map((member) => {
                const self = member.userId === viewerId;
                // Admins manage members and admins; only owners touch other owners.
                const manageable = admin && !self && (member.role !== "owner" || owner);
                return (
                  <MemberRow
                    actions={manageable ? memberActions(member) : []}
                    key={member.userId}
                    member={member}
                    reserveAction={admin}
                    self={self}
                  />
                );
              })}
            </Section>

            {admin && pendingInvites.length > 0 ? (
              <Section detail={String(pendingInvites.length)} prominent title="Pending Invites">
                {pendingInvites.map((item) => (
                  <InviteRow invite={item} key={item.id} onRevoke={revokeInvite} />
                ))}
              </Section>
            ) : null}

            <Section>
              <ActionRow destructive onPress={leave} title="Leave Team" />
              {owner ? <ActionRow destructive onPress={deleteTeam} title="Delete Team" /> : null}
            </Section>
          </>
        )}
      </List>
    </>
  );
}

const styles = StyleSheet.create({
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.m,
    marginTop: space.l,
    paddingHorizontal: metrics.rowPaddingHorizontal,
  },
  identityStacked: {
    flexDirection: "column",
    alignItems: "flex-start",
    gap: space.s,
  },
  identityCopy: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    gap: 2,
  },
  openCapsule: {
    minHeight: CAPSULE,
    justifyContent: "center",
    paddingHorizontal: space.xs,
    borderRadius: radius.capsule(CAPSULE),
    borderCurve: "continuous",
    backgroundColor: colors.accentSoft,
  },
  openCapsuleUrgent: {
    backgroundColor: colors.dangerSoft,
  },
});
