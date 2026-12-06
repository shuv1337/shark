import type { OncallGroupDto, OncallPageDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { OncallStatusRow, oncallStatus } from "../../../src/components/teams/oncall-status";
import { PageRow, sortPages } from "../../../src/components/teams/page-row";
import { ApiError, api, type OncallMeDto } from "../../../src/lib/api";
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
  escalationPolicySummary,
  isUnsupportedRoute,
  onPageClaimed,
  type ResourceLoadState,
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

type LoadFailure = "network" | "other";

/**
 * On Call, pushed from Teams: your status and open pages, then either a team's
 * rotations (`?team=`) or your own shortcuts to every team's rotations and
 * your next shifts. Every load guards against stale or cross-account results.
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
  const [me, setMe] = useState<OncallMeDto | null>(null);
  const [personalState, setPersonalState] = useState<ResourceLoadState>("loading");
  const [teamName, setTeamName] = useState<string | null>(paramTeamName);
  const [groups, setGroups] = useState<OncallGroupDto[] | null>(null);
  const [groupsState, setGroupsState] = useState<ResourceLoadState>("loading");
  const [groupsNetworkError, setGroupsNetworkError] = useState(false);
  const [teamPages, setTeamPages] = useState<OncallPageDto[] | null>(null);
  const [teamPagesState, setTeamPagesState] = useState<ResourceLoadState>("loading");
  const [teamPagesNetworkError, setTeamPagesNetworkError] = useState(false);
  const [teamMissing, setTeamMissing] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const guard = useRequestGuard(teamId, () => {
    setTeamName(paramTeamName);
    setGroups(null);
    setGroupsState("loading");
    setGroupsNetworkError(false);
    setTeamPages(null);
    setTeamPagesState("loading");
    setTeamPagesNetworkError(false);
    setTeamMissing(false);
    setFailure(null);
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: teamId and directoryGeneration trigger reloads when target or account scope changes.
  const load = useCallback(async () => {
    const read = guard.beginRead();
    const targetTeamId = read.target;

    if (simulatorPreview) {
      if (!read.isCurrentRead()) return;
      setMe(previewOncallMe);
      setPersonalState("ok");
      setUnsupported(false);
      setFailure(null);
      if (targetTeamId) {
        const previewTeam = previewTeams.find((team) => team.id === targetTeamId);
        if (!previewTeam) {
          setTeamName(null);
          setGroups(null);
          setGroupsState("ok");
          setTeamPages(null);
          setTeamPagesState("ok");
          setTeamMissing(true);
          return;
        }
        setTeamMissing(false);
        setTeamName(previewTeam.name);
        setGroups(previewOncallGroups.filter((group) => group.teamId === targetTeamId));
        setGroupsState("ok");
        setTeamPages(previewPages.filter((page) => page.teamId === targetTeamId));
        setTeamPagesState("ok");
      } else {
        setTeamMissing(false);
        setTeamName(null);
        setGroups(null);
        setGroupsState("ok");
        setTeamPages(null);
        setTeamPagesState("ok");
      }
      return;
    }

    const [meOutcome, teamOutcome, groupsOutcome, teamPagesOutcome] = await Promise.all([
      api.getMyOncall().then(
        (value) => ({ state: "ok" as const, value }),
        (error: unknown) =>
          isUnsupportedRoute(error)
            ? { state: "unsupported" as const }
            : { state: "failed" as const, network: isNetworkError(error) },
      ),
      targetTeamId
        ? api.getTeam(targetTeamId).then(
            (value) => ({ state: "ok" as const, value }),
            (error: unknown) =>
              isUnsupportedRoute(error)
                ? { state: "unsupported" as const }
                : error instanceof ApiError && error.status === 404
                  ? { state: "missing" as const }
                  : { state: "failed" as const, network: isNetworkError(error) },
          )
        : Promise.resolve(null),
      targetTeamId
        ? api.listOncallGroups(targetTeamId).then(
            (value) => ({ state: "ok" as const, value: value.groups }),
            (error: unknown) =>
              isUnsupportedRoute(error)
                ? { state: "unsupported" as const }
                : { state: "failed" as const, network: isNetworkError(error) },
          )
        : Promise.resolve(null),
      targetTeamId
        ? api.listTeamPages(targetTeamId, { status: "open" }).then(
            (value) => ({ state: "ok" as const, value: value.pages }),
            (error: unknown) =>
              isUnsupportedRoute(error)
                ? { state: "unsupported" as const }
                : { state: "failed" as const, network: isNetworkError(error) },
          )
        : Promise.resolve(null),
    ]);

    if (
      targetTeamId &&
      (teamOutcome?.state === "missing" ||
        (teamOutcome?.state === "unsupported" && meOutcome.state === "ok"))
    ) {
      if (read.isSameAccount()) {
        void refreshDirectory().catch(() => {});
      }
      if (read.isCurrentRead()) {
        setTeamName(null);
        setGroups(null);
        setGroupsState("ok");
        setTeamPages(null);
        setTeamPagesState("ok");
        setTeamMissing(true);
        setUnsupported(false);
        setFailure(null);
      }
      return;
    }

    if (!read.isCurrentRead()) return;

    if (
      meOutcome.state === "unsupported" ||
      groupsOutcome?.state === "unsupported" ||
      teamPagesOutcome?.state === "unsupported"
    ) {
      setUnsupported(true);
      setTeamMissing(false);
      setFailure(null);
      setPersonalState(meOutcome.state === "ok" ? "ok" : "unsupported");
      if (targetTeamId) {
        setGroups(null);
        setGroupsState("unsupported");
        setTeamPages(null);
        setTeamPagesState("unsupported");
      }
      return;
    }

    setUnsupported(false);
    setTeamMissing(false);

    if (meOutcome.state === "ok") {
      setMe(meOutcome.value);
      setPersonalState("ok");
      setFailure(null);
    } else {
      setPersonalState("failed");
      setFailure(meOutcome.network ? "network" : "other");
    }

    if (targetTeamId) {
      if (teamOutcome?.state === "ok") setTeamName(teamOutcome.value.team.name);

      if (groupsOutcome?.state === "ok") {
        setGroups(groupsOutcome.value);
        setGroupsState("ok");
        setGroupsNetworkError(false);
      } else if (groupsOutcome?.state === "failed") {
        setGroupsState("failed");
        setGroupsNetworkError(groupsOutcome.network);
      }

      if (teamPagesOutcome?.state === "ok") {
        setTeamPages(teamPagesOutcome.value);
        setTeamPagesState("ok");
        setTeamPagesNetworkError(false);
      } else if (teamPagesOutcome?.state === "failed") {
        setTeamPagesState("failed");
        setTeamPagesNetworkError(teamPagesOutcome.network);
      }
    } else {
      setTeamName(null);
      setGroups(null);
      setGroupsState("ok");
      setTeamPages(null);
      setTeamPagesState("ok");
    }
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

  return (
    <>
      <Stack.Screen options={{ title }} />
      <List
        onRefresh={me || failure || teamMissing ? () => void onRefresh() : undefined}
        refreshing={refreshing}
      >
        {teamMissing ? (
          <EmptyState
            message="It was deleted or you’re no longer a member."
            symbol="person.2"
            title="Team Unavailable"
          />
        ) : unsupported ? (
          <EmptyState
            message="This SHark server doesn’t support on-call yet."
            symbol="bell.slash"
            title="On Call Isn’t Available"
          />
        ) : !me ? (
          failure ? (
            <ErrorState
              network={failure === "network"}
              onRetry={() => {
                setFailure(null);
                void reload();
              }}
              title="Couldn’t Load On Call"
            />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            <Section
              footer={
                scopedPages.state === "ok" && pages.length === 0
                  ? "All quiet. No open pages."
                  : undefined
              }
            >
              <OncallStatusRow status={status} tinted />
            </Section>

            {scopedPages.state === "failed" ? (
              <ErrorState
                network={teamPagesNetworkError}
                onRetry={() => void reload()}
                title="Couldn’t Load Open Pages"
              />
            ) : scopedPages.state === "ok" && pages.length > 0 ? (
              <Section detail={String(pages.length)} prominent title="Open Pages">
                {pages.map((page) => (
                  <PageRow key={page.id} now={now} page={page} />
                ))}
              </Section>
            ) : null}

            {teamId && groupsState === "failed" && !groups ? (
              <ErrorState
                network={groupsNetworkError}
                onRetry={() => void reload()}
                title="Couldn’t Load Rotations"
              />
            ) : teamId && groups && groups.length > 0 ? (
              <Section prominent title="Rotations">
                {groups.map((group) => (
                  <RotationRow group={group} key={group.id} now={now} viewerId={viewerId} />
                ))}
              </Section>
            ) : teamId && groupsState === "ok" && groups?.length === 0 ? (
              <Section
                footer="No on-call rotations for this team yet."
                prominent
                title="Rotations"
              />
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
