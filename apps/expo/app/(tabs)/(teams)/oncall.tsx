import type { OncallGroupDto, OncallPageDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { OncallStatusRow, oncallStatus } from "../../../src/components/teams/oncall-status";
import { PageRow, sortPages } from "../../../src/components/teams/page-row";
import { api, type OncallMeDto } from "../../../src/lib/api";
import {
  getDirectoryGeneration,
  refreshDirectory,
  useDirectory,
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
import { escalationPolicySummary, isUnsupportedRoute, onPageClaimed } from "../../../src/lib/teams";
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
  const router = useRouter();
  const directory = useDirectory();
  const params = useLocalSearchParams<{ team?: string; name?: string }>();
  const teamId = typeof params.team === "string" && params.team ? params.team : null;
  const paramTeamName = typeof params.name === "string" && params.name ? params.name : null;
  const viewerId = simulatorPreview ? previewViewer.userId : session?.user.id;
  const [me, setMe] = useState<OncallMeDto | null>(null);
  const [teamName, setTeamName] = useState<string | null>(paramTeamName);
  const [groups, setGroups] = useState<OncallGroupDto[] | null>(null);
  const [teamPages, setTeamPages] = useState<OncallPageDto[] | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const currentTeamIdRef = useRef<string | null>(teamId);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (currentTeamIdRef.current !== teamId) {
      currentTeamIdRef.current = teamId;
      loadSeq.current += 1;
      setTeamName(paramTeamName);
      setGroups(null);
      setTeamPages(null);
      setFailure(null);
    }
  }, [paramTeamName, teamId]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const generation = getDirectoryGeneration();
    const targetTeamId = teamId;
    const isCurrent = () =>
      mounted.current &&
      seq === loadSeq.current &&
      generation === getDirectoryGeneration() &&
      currentTeamIdRef.current === targetTeamId;

    if (simulatorPreview) {
      if (!isCurrent()) return;
      setMe(previewOncallMe);
      if (targetTeamId) {
        setTeamName(previewTeams.find((team) => team.id === targetTeamId)?.name ?? null);
        setGroups(previewOncallGroups.filter((group) => group.teamId === targetTeamId));
        setTeamPages(previewPages.filter((page) => page.teamId === targetTeamId));
      } else {
        setTeamName(null);
        setGroups(null);
        setTeamPages(null);
      }
      setFailure(null);
      return;
    }
    try {
      const [mine, team, groupResult, pageResult] = await Promise.all([
        api.getMyOncall(),
        targetTeamId ? api.getTeam(targetTeamId).catch(() => null) : null,
        targetTeamId ? api.listOncallGroups(targetTeamId).catch(() => null) : null,
        targetTeamId ? api.listTeamPages(targetTeamId, { status: "open" }).catch(() => null) : null,
      ]);
      if (!isCurrent()) return;
      setMe(mine);
      if (team) setTeamName(team.team.name);
      else if (!targetTeamId) setTeamName(null);
      setGroups(groupResult?.groups ?? null);
      setTeamPages(pageResult?.pages ?? null);
      setUnsupported(false);
      setFailure(null);
    } catch (cause) {
      if (!isCurrent()) return;
      if (isUnsupportedRoute(cause)) setUnsupported(true);
      else setFailure(isNetworkError(cause) ? "network" : "other");
    }
  }, [teamId]);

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
    if (mounted.current) setRefreshing(false);
  };

  const status = oncallStatus(me, now);
  const upcoming = useMemo(
    () => (me?.shifts ?? []).filter((item) => Date.parse(item.startsAt) > now),
    [me, now],
  );
  const pages = useMemo(
    () => sortPages((teamPages ?? me?.pages ?? []).filter((page) => page.status !== "resolved")),
    [me, teamPages],
  );
  const rotationTeams = (directory?.teams ?? []).filter((team) => team.oncallGroupCount > 0);
  const title = teamId ? (teamName ? `${teamName} On Call` : "On Call") : "On Call";

  return (
    <>
      <Stack.Screen options={{ title }} />
      <List onRefresh={me || failure ? () => void onRefresh() : undefined} refreshing={refreshing}>
        {unsupported ? (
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
            <Section footer={pages.length === 0 ? "All quiet. No open pages." : undefined}>
              <OncallStatusRow status={status} tinted />
            </Section>

            {pages.length > 0 ? (
              <Section detail={String(pages.length)} prominent title="Open Pages">
                {pages.map((page) => (
                  <PageRow key={page.id} now={now} page={page} />
                ))}
              </Section>
            ) : null}

            {teamId && groups && groups.length > 0 ? (
              <Section prominent title="Rotations">
                {groups.map((group) => (
                  <RotationRow group={group} key={group.id} now={now} viewerId={viewerId} />
                ))}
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
