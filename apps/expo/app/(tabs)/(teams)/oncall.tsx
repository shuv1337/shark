import type { OncallGroupDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { OncallStatusRow, oncallStatus } from "../../../src/components/teams/oncall-status";
import { PageRow, sortPages } from "../../../src/components/teams/page-row";
import { api } from "../../../src/lib/api";
import {
  refreshDirectory,
  useDirectory,
  useDirectoryGeneration,
} from "../../../src/lib/app-directory";
import { useSession } from "../../../src/lib/auth";
import { formatHandoffClock, formatUpcoming } from "../../../src/lib/dates";
import {
  previewOncallGroups,
  previewOncallMe,
  previewPages,
  previewTeams,
  previewViewer,
} from "../../../src/lib/inbox-preview";
import {
  classifyOncallEndpointError,
  escalationPolicySummary,
  type OncallLoadSnapshot,
  onPageClaimed,
  reduceOncallLoad,
  resolveScopedOpenPages,
} from "../../../src/lib/teams";
import { useRequestGuard } from "../../../src/lib/use-request-guard";
import { spoken } from "../../../src/ui/a11y";
import { Avatar } from "../../../src/ui/avatar";
import { EmptyState, ErrorState, isNetworkError, LoadingState } from "../../../src/ui/empty-state";
import { Cell, List, Row, Section, useStackedRows, useTextMeasure } from "../../../src/ui/list";
import { Text } from "../../../src/ui/text";
import { space } from "../../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
/** Relative times and "until" lines move on once a minute. */
const TICK_MS = 60_000;
const TEAM_AVATAR = 36;
const SHIFT_AVATAR = 22;

function initialLoadSnapshot(teamName: string | null): OncallLoadSnapshot {
  return {
    me: null,
    personalState: "loading",
    personalNetworkError: false,
    teamName,
    groups: null,
    groupsState: "loading",
    groupsNetworkError: false,
    teamPages: null,
    teamPagesState: "loading",
    teamPagesNetworkError: false,
    teamMissing: false,
  };
}

/**
 * On Call, pushed from Teams: your status and open pages, then either a team's
 * rotations (`?team=`) or your own shortcuts to every team's rotations and
 * your next shifts. Personal and team sections load and render independently,
 * distinguishing route 404 (unsupported) from resource 404 (team unavailable)
 * and preserving last-loaded data for the same scope on transient failures.
 */
export default function OncallScreen() {
  const { data: session } = useSession();
  const directoryGeneration = useDirectoryGeneration();
  const router = useRouter();
  const directory = useDirectory();
  const params = useLocalSearchParams<{ team?: string; name?: string }>();
  const teamId = typeof params.team === "string" && params.team ? params.team : null;
  const paramTeamName = typeof params.name === "string" && params.name ? params.name : null;
  const viewerId = simulatorPreview ? previewViewer.userId : session?.user.id;
  const [snapshot, setSnapshot] = useState<OncallLoadSnapshot>(() =>
    initialLoadSnapshot(paramTeamName),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const guard = useRequestGuard(teamId, () => {
    setSnapshot((prev) => ({
      ...prev,
      teamName: paramTeamName,
      groups: null,
      groupsState: "loading",
      groupsNetworkError: false,
      teamPages: null,
      teamPagesState: "loading",
      teamPagesNetworkError: false,
      teamMissing: false,
    }));
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: teamId and directoryGeneration trigger reloads when target or account scope changes.
  const load = useCallback(async () => {
    const read = guard.beginRead();
    const targetTeamId = read.target;

    if (simulatorPreview) {
      if (!read.isCurrentRead()) return;
      if (targetTeamId) {
        const previewTeam = previewTeams.find((team) => team.id === targetTeamId);
        if (!previewTeam) {
          setSnapshot((prev) => ({
            ...prev,
            me: previewOncallMe,
            personalState: "ok",
            personalNetworkError: false,
            teamName: null,
            groups: null,
            groupsState: "ok",
            groupsNetworkError: false,
            teamPages: null,
            teamPagesState: "ok",
            teamPagesNetworkError: false,
            teamMissing: true,
          }));
          return;
        }
        setSnapshot({
          me: previewOncallMe,
          personalState: "ok",
          personalNetworkError: false,
          teamName: previewTeam.name,
          groups: previewOncallGroups.filter((group) => group.teamId === targetTeamId),
          groupsState: "ok",
          groupsNetworkError: false,
          teamPages: previewPages.filter((page) => page.teamId === targetTeamId),
          teamPagesState: "ok",
          teamPagesNetworkError: false,
          teamMissing: false,
        });
      } else {
        setSnapshot({
          me: previewOncallMe,
          personalState: "ok",
          personalNetworkError: false,
          teamName: null,
          groups: null,
          groupsState: "ok",
          groupsNetworkError: false,
          teamPages: null,
          teamPagesState: "ok",
          teamPagesNetworkError: false,
          teamMissing: false,
        });
      }
      return;
    }

    const [meOutcome, teamOutcome, groupsOutcome, teamPagesOutcome] = await Promise.all([
      api.getMyOncall().then(
        (value) => ({ state: "ok" as const, value }),
        (error: unknown) => classifyOncallEndpointError(error, isNetworkError),
      ),
      targetTeamId
        ? api.getTeam(targetTeamId).then(
            (value) => ({ state: "ok" as const, value: { name: value.team.name } }),
            (error: unknown) => classifyOncallEndpointError(error, isNetworkError),
          )
        : Promise.resolve(null),
      targetTeamId
        ? api.listOncallGroups(targetTeamId).then(
            (value) => ({ state: "ok" as const, value: value.groups }),
            (error: unknown) => classifyOncallEndpointError(error, isNetworkError),
          )
        : Promise.resolve(null),
      targetTeamId
        ? api.listTeamPages(targetTeamId, { status: "open" }).then(
            (value) => ({ state: "ok" as const, value: value.pages }),
            (error: unknown) => classifyOncallEndpointError(error, isNetworkError),
          )
        : Promise.resolve(null),
    ]);

    const teamResourceMissing =
      Boolean(targetTeamId) &&
      (teamOutcome?.state === "missing" ||
        groupsOutcome?.state === "missing" ||
        teamPagesOutcome?.state === "missing");
    if (teamResourceMissing && read.isSameAccount()) {
      void refreshDirectory().catch(() => {});
    }

    if (!read.isCurrentRead()) return;

    setSnapshot((prev) =>
      reduceOncallLoad(prev, {
        teamId: targetTeamId,
        meOutcome,
        teamOutcome,
        groupsOutcome,
        teamPagesOutcome,
      }),
    );
  }, [directoryGeneration, guard, teamId]);

  /**
   * Reloads this screen together with the app directory, so the Teams badge,
   * pages accessory, and these lists always agree.
   */
  const reload = useCallback(
    () => Promise.all([load(), refreshDirectory().catch(() => {})]),
    [load],
  );

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  // Someone else claimed a page.
  useEffect(() => onPageClaimed(() => void reload()), [reload]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const onRefresh = async () => {
    setRefreshing(true);
    await reload();
    if (guard.isMounted()) setRefreshing(false);
  };

  const {
    me,
    personalState,
    personalNetworkError,
    teamName,
    groups,
    groupsState,
    groupsNetworkError,
    teamPages,
    teamPagesState,
    teamPagesNetworkError,
    teamMissing,
  } = snapshot;

  const status = oncallStatus(me, now);
  const upcoming = useMemo(
    () => (me?.shifts ?? []).filter((item) => Date.parse(item.startsAt) > now),
    [me, now],
  );
  const scopedPages = useMemo(
    () =>
      resolveScopedOpenPages({
        teamId,
        personalPages: me?.pages ?? null,
        personalState,
        teamPages,
        teamPagesState,
      }),
    [me, personalState, teamId, teamPages, teamPagesState],
  );
  const pages = useMemo(() => sortPages(scopedPages.pages), [scopedPages.pages]);
  const rotationTeams = (directory?.teams ?? []).filter((team) => team.oncallGroupCount > 0);
  const title = teamId ? (teamName ? `${teamName} On Call` : "On Call") : "On Call";

  const allUnsupported = teamId
    ? personalState === "unsupported" &&
      groupsState === "unsupported" &&
      teamPagesState === "unsupported"
    : personalState === "unsupported";
  const teamUnsupported =
    Boolean(teamId) && groupsState === "unsupported" && teamPagesState === "unsupported";
  const initialLoading = teamId
    ? personalState === "loading" && groupsState === "loading" && teamPagesState === "loading"
    : personalState === "loading" && !me;
  const canRefresh = Boolean(
    me ||
      groups ||
      teamPages ||
      teamMissing ||
      personalState === "failed" ||
      groupsState === "failed" ||
      teamPagesState === "failed",
  );

  return (
    <>
      <Stack.Screen options={{ title }} />
      <List onRefresh={canRefresh ? () => void onRefresh() : undefined} refreshing={refreshing}>
        {teamMissing ? (
          <EmptyState
            message="It was deleted or you’re no longer a member."
            symbol="person.2"
            title="Team Unavailable"
          />
        ) : allUnsupported ? (
          <EmptyState
            message="This SHark server doesn’t support on-call yet."
            symbol="bell.slash"
            title="On Call Isn’t Available"
          />
        ) : initialLoading ? (
          <LoadingState />
        ) : !teamId && !me && personalState === "failed" ? (
          <ErrorState
            network={personalNetworkError}
            onRetry={() => void reload()}
            title="Couldn’t Load On Call"
          />
        ) : (
          <>
            {personalState === "unsupported" ? null : me ? (
              <Section
                footer={
                  scopedPages.state === "ok" && !scopedPages.stale && pages.length === 0
                    ? "All quiet. No open pages."
                    : undefined
                }
              >
                <OncallStatusRow status={status} tinted />
                {personalState === "failed" ? (
                  <Row
                    accessibilityHint="Retries refreshing your on-call status"
                    onPress={() => void reload()}
                    subtitle="Showing last loaded status. Tap to try again."
                    symbol="arrow.clockwise"
                    symbolColor="secondaryLabel"
                    title="Couldn’t Refresh Status"
                  />
                ) : null}
              </Section>
            ) : personalState === "failed" ? (
              <Section>
                <Row
                  accessibilityHint="Retries loading your on-call status"
                  onPress={() => void reload()}
                  subtitle="Tap to try again."
                  symbol="exclamationmark.triangle"
                  symbolColor="secondaryLabel"
                  title="Couldn’t Load Your Status"
                />
              </Section>
            ) : null}

            {teamUnsupported ? (
              <EmptyState
                message="This SHark server doesn’t support team on-call yet."
                symbol="bell.slash"
                title="On Call Isn’t Available"
              />
            ) : scopedPages.state === "failed" && !scopedPages.stale ? (
              <ErrorState
                network={teamId ? teamPagesNetworkError : personalNetworkError}
                onRetry={() => void reload()}
                title="Couldn’t Load Open Pages"
              />
            ) : pages.length > 0 || scopedPages.stale ? (
              <Section
                detail={pages.length > 0 ? String(pages.length) : undefined}
                prominent
                title="Open Pages"
              >
                {scopedPages.stale ? (
                  <Row
                    accessibilityHint="Retries loading open pages"
                    onPress={() => void reload()}
                    subtitle={
                      pages.length > 0
                        ? "Showing last loaded pages. Tap to try again."
                        : "Tap to try again."
                    }
                    symbol="arrow.clockwise"
                    symbolColor="secondaryLabel"
                    title="Couldn’t Refresh Open Pages"
                  />
                ) : null}
                {pages.map((page) => (
                  <PageRow key={page.id} now={now} page={page} />
                ))}
              </Section>
            ) : null}

            {!teamId || teamUnsupported ? null : groupsState === "failed" && !groups ? (
              <ErrorState
                network={groupsNetworkError}
                onRetry={() => void reload()}
                title="Couldn’t Load Rotations"
              />
            ) : groups && groups.length > 0 ? (
              <Section prominent title="Rotations">
                {groupsState === "failed" ? (
                  <Row
                    accessibilityHint="Retries refreshing rotations"
                    onPress={() => void reload()}
                    subtitle="Showing last loaded rotations. Tap to try again."
                    symbol="arrow.clockwise"
                    symbolColor="secondaryLabel"
                    title="Couldn’t Refresh Rotations"
                  />
                ) : null}
                {groups.map((group) => (
                  <RotationRow group={group} key={group.id} now={now} viewerId={viewerId} />
                ))}
              </Section>
            ) : groupsState === "ok" && groups?.length === 0 ? (
              <Section
                footer="No on-call rotations for this team yet."
                prominent
                title="Rotations"
              />
            ) : groupsState === "failed" && groups?.length === 0 ? (
              <Section prominent title="Rotations">
                <Row
                  accessibilityHint="Retries refreshing rotations"
                  onPress={() => void reload()}
                  subtitle="Tap to try again."
                  symbol="arrow.clockwise"
                  symbolColor="secondaryLabel"
                  title="Couldn’t Refresh Rotations"
                />
              </Section>
            ) : null}

            {!teamId && rotationTeams.length > 0 ? (
              <Section prominent title="Team Rotations">
                {rotationTeams.map((team) => (
                  <Row
                    accessibilityHint="Shows the team’s rotations and open pages"
                    chevron
                    key={team.id}
                    leading={<Avatar name={team.name} size={TEAM_AVATAR} />}
                    leadingWidth={TEAM_AVATAR}
                    onPress={() =>
                      router.push({
                        pathname: "/oncall",
                        params: { team: team.id, name: team.name },
                      })
                    }
                    subtitle={
                      team.oncallGroupCount === 1
                        ? "1 on-call group"
                        : `${team.oncallGroupCount} on-call groups`
                    }
                    title={team.name}
                  />
                ))}
              </Section>
            ) : null}

            {!teamId && upcoming.length > 0 ? (
              <Section prominent title="Your Next Shifts">
                {upcoming.map((item) => (
                  <Row
                    key={`${item.groupId}-${item.startsAt}`}
                    subtitle={`${item.teamName}\n${formatUpcoming(item.startsAt, now)} – ${formatUpcoming(item.endsAt, now)}`}
                    title={item.groupName}
                  />
                ))}
              </Section>
            ) : null}
          </>
        )}
      </List>
    </>
  );
}

/**
 * One on-call group of a team: name and handoff, its escalation policy, and
 * the next four shifts with who covers them.
 */
function RotationRow({
  group,
  now,
  viewerId,
}: {
  group: OncallGroupDto;
  now: number;
  viewerId: string | undefined;
}) {
  const stacked = useStackedRows();
  const measure = useTextMeasure();
  // The handoff on this device's clock, like the shifts under it.
  const handoff = formatHandoffClock(group.rotation.handoffAt, group.rotation.timezone, now);
  const schedule = `${group.rotation.period === "weekly" ? "Weekly" : "Daily"} · ${handoff}`;
  const chain = escalationPolicySummary(group);
  // Keep each arrow attached to the step before it so wrapped lines never start with "→".
  const flow = chain.replace(/ →/g, "\u00A0→");
  return (
    <Cell style={styles.rotation}>
      <View
        accessibilityLabel={spoken(group.name, schedule, chain)}
        accessible
        style={styles.rotationCopy}
      >
        <View style={[styles.rotationHeader, stacked && styles.stacked]}>
          <Text style={styles.flex} variant="body" weight="600">
            {group.name}
          </Text>
          <Text color="secondaryLabel" tabular variant="subheadline">
            {schedule}
          </Text>
        </View>
        <Text color="secondaryLabel" style={measure} variant="subheadline">
          {flow}
        </Text>
      </View>
      {group.upcoming.slice(0, 4).map((item, index) => {
        const live = index === 0 && group.current !== null;
        const you = item.person.userId === viewerId;
        const name = `${you ? "You" : item.person.name}${item.override ? " (cover)" : ""}`;
        const when = live
          ? `Now – ${formatUpcoming(item.endsAt, now)}`
          : formatUpcoming(item.startsAt, now);
        return (
          <View
            accessibilityLabel={`${when}: ${you ? "you" : item.person.name}${item.override ? ", covering" : ""}`}
            accessible
            key={`${item.startsAt}-${item.person.userId}`}
            style={[styles.shift, stacked && styles.stacked]}
          >
            <View style={styles.shiftPerson}>
              <Avatar image={item.person.image} name={item.person.name} size={SHIFT_AVATAR} />
              <Text
                color={live ? "label" : "secondaryLabel"}
                numberOfLines={stacked ? undefined : 1}
                style={styles.flex}
                variant="subheadline"
                weight={live ? "600" : undefined}
              >
                {name}
              </Text>
            </View>
            <Text color="secondaryLabel" tabular variant="subheadline">
              {when}
            </Text>
          </View>
        );
      })}
    </Cell>
  );
}

const styles = StyleSheet.create({
  rotation: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.xs,
    paddingVertical: space.s,
  },
  rotationCopy: {
    gap: 2,
    marginBottom: space.xxs,
  },
  rotationHeader: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: space.xs,
  },
  shift: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  shiftPerson: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  stacked: {
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 2,
  },
  flex: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
  },
});
