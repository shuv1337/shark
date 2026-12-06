import type { InboxItemDto } from "@hark/contracts";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import {
  activityItemDotTone,
  activityItemStateLabel,
  activityItemTextTone,
} from "../../lib/activity-feed";
import { formatListDate } from "../../lib/dates";
import { spoken } from "../../ui/a11y";
import { SourceAvatar } from "../../ui/avatar";
import { Cell, Chevron, useStackedRows, useTextMeasure } from "../../ui/list";
import { StatusDot } from "../../ui/status-dot";
import { Text } from "../../ui/text";
import { colors, metrics, space } from "../../ui/tokens";
import { activityKindLabel } from "./format";

export const ACTIVITY_AVATAR = 30;
const MIN_HEIGHT = 76;

export interface ActivityRowProps {
  item: InboxItemDto;
  /** The plain list's screen margin, so rows line up with the title. */
  margin: number;
  onPress: (item: InboxItemDto) => void;
}

/**
 * One row in All Activity (the durable inbox): source avatar with unread dot,
 * title, source + kind, body preview, status dot + outcome, time, and chevron.
 */
export const ActivityRow = memo(function ActivityRow({ item, margin, onPress }: ActivityRowProps) {
  const stacked = useStackedRows();
  const measure = useTextMeasure();
  const wide = measure !== null;
  const unread = !item.readAt;
  const time = formatListDate(item.occurredAt);
  const kind = activityKindLabel(item.kind);
  const stateLabel = activityItemStateLabel(item);
  const dotTone = activityItemDotTone(item);
  const textTone = activityItemTextTone(item);
  const titleVariant = unread ? "headline" : "subheadline";

  const timeText = (
    <Text color="tertiaryLabel" tabular variant="footnote">
      {time}
    </Text>
  );

  return (
    <Cell
      accessibilityHint="Shows notification details"
      accessibilityLabel={spoken(
        unread ? "Unread" : null,
        item.title,
        `${item.sourceName}, ${kind}`,
        item.body,
        stateLabel,
        time,
      )}
      accessibilityRole="button"
      accessible
      minHeight={MIN_HEIGHT}
      onPress={() => onPress(item)}
      separatorInset={margin + ACTIVITY_AVATAR + metrics.rowAccessoryGap}
      style={[styles.row, { paddingHorizontal: margin }]}
    >
      <View style={styles.avatarWrap}>
        <SourceAvatar name={item.sourceName} size={ACTIVITY_AVATAR} url={item.sourceImageUrl} />
        {unread ? <View style={styles.unreadDot} /> : null}
      </View>
      <View style={[styles.copy, measure]}>
        <View style={styles.titleLine}>
          <Text
            numberOfLines={stacked ? undefined : 1}
            style={styles.title}
            variant={titleVariant}
            weight="600"
          >
            {item.title}
          </Text>
          {stacked || wide ? null : timeText}
        </View>
        <Text color="tertiaryLabel" numberOfLines={stacked ? undefined : 1} variant="footnote">
          {`${item.sourceName} · ${kind}`}
        </Text>
        {item.body ? (
          <Text color="secondaryLabel" numberOfLines={stacked ? 4 : 2} variant="subheadline">
            {item.body}
          </Text>
        ) : null}
        <View style={styles.stateLine}>
          <StatusDot color={dotTone} size={7} />
          <Text
            color={textTone}
            numberOfLines={stacked ? undefined : 1}
            variant="footnote"
            weight={item.needsAction ? "600" : undefined}
          >
            {stateLabel}
          </Text>
        </View>
        {stacked ? timeText : null}
      </View>
      {wide ? <View style={styles.trailingTime}>{timeText}</View> : null}
      <View style={styles.chevron}>
        <Chevron />
      </View>
    </Cell>
  );
});

const styles = StyleSheet.create({
  row: {
    alignItems: "flex-start",
    backgroundColor: colors.background,
  },
  avatarWrap: {
    marginTop: 2,
  },
  unreadDot: {
    position: "absolute",
    right: -2,
    bottom: -2,
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 2,
    borderColor: colors.background,
    backgroundColor: colors.accent,
  },
  copy: {
    minWidth: 0,
    flex: 1,
    gap: 2,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: space.xs,
  },
  title: {
    minWidth: 0,
    flex: 1,
  },
  stateLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  trailingTime: {
    paddingTop: 2,
  },
  chevron: {
    alignSelf: "center",
  },
});
