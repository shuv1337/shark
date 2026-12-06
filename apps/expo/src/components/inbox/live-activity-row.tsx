import type { InboxLiveActivityDto } from "@hark/contracts";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { spoken } from "../../ui/a11y";
import { SourceAvatar } from "../../ui/avatar";
import { Cell, useStackedRows, useTextMeasure } from "../../ui/list";
import { ProgressBar } from "../../ui/progress-bar";
import { Text } from "../../ui/text";
import { metrics, space } from "../../ui/tokens";

const AVATAR = 32;

/** A Live Activity in progress: who, what, how far. Not pressable. */
export const LiveActivityRow = memo(function LiveActivityRow({
  item,
}: {
  item: InboxLiveActivityDto;
}) {
  const stacked = useStackedRows();
  const measure = useTextMeasure();
  const wide = measure !== null;
  const progress = item.props.progress;
  const percent = progress !== undefined ? Math.round(progress * 100) : null;
  const detail = `${item.sourceName} · ${item.props.detail ?? item.props.status}`;
  const percentText = (
    <Text color="accent" tabular variant="subheadline" weight="600">
      {`${percent}%`}
    </Text>
  );
  return (
    <Cell
      accessibilityLabel={spoken(
        item.props.title,
        detail,
        percent !== null && `${percent} percent`,
      )}
      accessible
      minHeight={metrics.rowMinHeightSubtitle}
      separatorInset={metrics.rowPaddingHorizontal + AVATAR + metrics.rowAccessoryGap}
    >
      <SourceAvatar name={item.sourceName} size={AVATAR} url={item.sourceImageUrl} />
      <View style={styles.copy}>
        <View style={[styles.text, measure]}>
          <View style={styles.titleLine}>
            <Text
              numberOfLines={stacked ? undefined : 2}
              style={styles.title}
              variant="body"
              weight="600"
            >
              {item.props.title}
            </Text>
            {percent !== null && !wide ? percentText : null}
          </View>
          <Text
            color="secondaryLabel"
            numberOfLines={stacked ? undefined : wide ? 1 : 2}
            variant="subheadline"
          >
            {detail}
          </Text>
        </View>
        {progress !== undefined ? (
          <View style={styles.progress}>
            <View style={styles.bar}>
              <ProgressBar value={progress} />
            </View>
            {percent !== null && wide ? percentText : null}
          </View>
        ) : null}
      </View>
    </Cell>
  );
});

const styles = StyleSheet.create({
  copy: {
    minWidth: 0,
    flex: 1,
  },
  text: {
    gap: 2,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: space.xs,
  },
  title: {
    flex: 1,
  },
  progress: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.m,
    marginTop: space.xs,
  },
  bar: {
    flex: 1,
  },
});
