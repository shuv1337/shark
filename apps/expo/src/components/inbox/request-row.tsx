import type { InboxInteractionDto } from "@hark/contracts";
import { SymbolView } from "expo-symbols";
import { memo } from "react";
import { type AccessibilityActionEvent, StyleSheet, View } from "react-native";
import { formatAgo, formatTimeLeft, spokenTime } from "../../lib/dates";
import { type RequestAnswer, type RequestOutcome, useHasReplyDraft } from "../../lib/inbox-cache";
import { spoken } from "../../ui/a11y";
import { SourceAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Cell, useStackedRows, useTextMeasure } from "../../ui/list";
import { Text, useFontScale } from "../../ui/text";
import { colors, metrics, space } from "../../ui/tokens";
import { outcomeLine } from "./format";

export type RequestAction = Exclude<RequestAnswer, "reply">;

interface RequestRowProps {
  item: InboxInteractionDto;
  projectName: string | null;
  /** This row's response is being sent. */
  sending: boolean;
  /** Any response is being sent for this row: actions wait. */
  busy: boolean;
  /** The previous answer could not be saved (e.g. queue full or storage error); distinct from queued. */
  notSaved?: boolean;
  /**
   * The request stopped waiting while on screen (answered here or on another
   * device, expired, withdrawn): what happened shows where the buttons were.
   */
  outcome: RequestOutcome | null;
  /** Re-renders the relative times; pass the Inbox's minute tick. */
  now: number;
  onRespond: (item: InboxInteractionDto, action: RequestAction) => void;
  onReply: (item: InboxInteractionDto, projectName: string | null) => void;
}

/**
 * A request waiting on you: who asks, what, how long is left, and its answers
 * as flat buttons. Once it stops waiting, the row keeps its exact height by
 * leaving the countdown and buttons laid out invisibly while drawing the
 * outcome over them so nothing jumps under a finger.
 */
export const RequestRow = memo(function RequestRow({
  item,
  projectName,
  sending,
  busy,
  notSaved = false,
  outcome,
  now,
  onRespond,
  onReply,
}: RequestRowProps) {
  const stacked = useStackedRows();
  const measure = useTextMeasure();
  const wide = measure !== null;
  const scale = useFontScale();
  const draft = useHasReplyDraft(item.id);
  const answers =
    item.kind === "approval"
      ? {
          primary: { action: "approve" as const, label: item.primaryLabel ?? "Approve" },
          secondary: { action: "deny" as const, label: item.secondaryLabel ?? "Deny" },
        }
      : item.kind === "yes_no"
        ? {
            primary: { action: "yes" as const, label: item.primaryLabel ?? "Yes" },
            secondary: { action: "no" as const, label: item.secondaryLabel ?? "No" },
          }
        : null;

  const source = projectName ? `${item.sourceName}, ${projectName}` : item.sourceName;
  const result = outcome ? outcomeLine(outcome) : null;
  const label = spoken(
    item.title,
    item.prompt,
    source,
    result ? result.text : spokenTime(formatTimeLeft(item.expiresAt, now)),
    result?.note ?? (notSaved ? "Not saved, try again" : undefined),
  );
  const actions = outcome
    ? undefined
    : answers
      ? [
          { name: answers.primary.action, label: answers.primary.label },
          { name: answers.secondary.action, label: answers.secondary.label },
        ]
      : [{ name: "reply", label: "Reply" }];
  const time = (
    <Text color="tertiaryLabel" tabular variant="footnote">
      {formatAgo(item.createdAt, now)}
    </Text>
  );
  const settled = outcome !== null;
  const inactive = busy || settled;
  const onAccessibilityAction = (event: AccessibilityActionEvent) => {
    const name = event.nativeEvent.actionName;
    if (inactive) return;
    if (name === "reply") onReply(item, projectName);
    else if (answers && (name === answers.primary.action || name === answers.secondary.action)) {
      onRespond(item, name);
    }
  };

  const countdown = (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.meta, settled && styles.spent]}
    >
      <SymbolView name="clock" size={Math.round(12 * scale)} tintColor={colors.tertiaryLabel} />
      <Text color="tertiaryLabel" tabular variant="footnote">
        {formatTimeLeft(item.expiresAt, now)}
      </Text>
      {notSaved && !settled ? (
        <>
          <Text color="tertiaryLabel" variant="footnote">
            ·
          </Text>
          <SymbolView
            name="exclamationmark.circle.fill"
            size={Math.round(12 * scale)}
            tintColor={colors.danger}
          />
          <Text color="danger" variant="footnote" weight="600">
            Not saved — try again
          </Text>
        </>
      ) : null}
    </View>
  );
  const meta = (
    <View>
      {countdown}
      {result && wide ? (
        <View importantForAccessibility="no-hide-descendants" style={styles.noteOverlay}>
          <Text color="secondaryLabel" numberOfLines={1} variant="footnote">
            {result.note}
          </Text>
        </View>
      ) : null}
    </View>
  );
  const copy = (
    <View
      accessibilityActions={actions}
      accessibilityLabel={label}
      accessible
      onAccessibilityAction={onAccessibilityAction}
      style={[wide ? [styles.copyWide, measure] : styles.full, styles.copy]}
    >
      <View style={styles.sourceLine}>
        <SourceAvatar name={item.sourceName} size={24} url={item.sourceImageUrl} />
        <Text
          color="secondaryLabel"
          numberOfLines={stacked ? undefined : 1}
          style={styles.source}
          variant="footnote"
        >
          <Text color="secondaryLabel" variant="footnote" weight="600">
            {item.sourceName}
          </Text>
          {projectName ? ` · ${projectName}` : ""}
        </Text>
        {stacked || wide ? null : time}
      </View>
      {stacked ? time : null}
      <Text
        color={settled ? "secondaryLabel" : "label"}
        numberOfLines={stacked ? undefined : 2}
        variant="headline"
      >
        {item.title}
      </Text>
      <Text color="secondaryLabel" numberOfLines={stacked ? undefined : 6} variant="subheadline">
        {item.prompt}
      </Text>
      {wide ? meta : null}
    </View>
  );
  const buttons = (
    <View style={wide ? styles.full : [styles.full, styles.footButtons]}>
      <View
        accessibilityElementsHidden={settled}
        importantForAccessibility={settled ? "no-hide-descendants" : "auto"}
        pointerEvents={settled ? "none" : "auto"}
        style={[styles.actions, stacked && styles.actionsStacked, settled && styles.spent]}
      >
        {answers ? (
          <>
            <Button
              disabled={inactive}
              onPress={() => onRespond(item, answers.secondary.action)}
              style={stacked ? null : styles.action}
              title={answers.secondary.label}
              variant="bordered"
            />
            <Button
              busy={sending}
              busyTitle="Sending…"
              disabled={inactive}
              onPress={() => onRespond(item, answers.primary.action)}
              style={stacked ? null : styles.action}
              title={answers.primary.label}
              variant="prominent"
            />
          </>
        ) : (
          <Button
            accessibilityHint={draft ? "Opens your saved reply" : "Opens a reply sheet"}
            disabled={inactive}
            onPress={() => onReply(item, projectName)}
            style={stacked ? null : styles.action}
            symbol={draft ? "pencil" : "arrowshape.turn.up.left"}
            title={draft ? "Edit Draft…" : "Reply…"}
            variant="bordered"
          />
        )}
      </View>
      {result && wide ? <OutcomeLine {...result} scale={scale} trailing /> : null}
    </View>
  );

  if (wide) {
    return (
      <Cell style={[styles.row, styles.rowWide]}>
        {copy}
        <View style={styles.trailing}>
          <View style={styles.timeWide}>{time}</View>
          {buttons}
        </View>
      </Cell>
    );
  }
  return (
    <Cell style={styles.row}>
      {copy}
      <View style={styles.foot}>
        {countdown}
        {buttons}
        {result ? <OutcomeBlock {...result} scale={scale} /> : null}
      </View>
    </Cell>
  );
});

function OutcomeBlock({
  text,
  symbol,
  done,
  note,
  scale,
}: ReturnType<typeof outcomeLine> & { scale: number }) {
  return (
    <View importantForAccessibility="no-hide-descendants" style={styles.block}>
      <View style={styles.blockAnswer}>
        <SymbolView
          name={symbol}
          size={Math.round(17 * scale)}
          tintColor={done ? colors.accent : colors.secondaryLabel}
        />
        <Text
          color={done ? "accent" : "secondaryLabel"}
          style={styles.answerText}
          variant="subheadline"
          weight="600"
        >
          {text}
        </Text>
      </View>
      <Text align="center" color="secondaryLabel" variant="footnote">
        {note}
      </Text>
    </View>
  );
}

function OutcomeLine({
  text,
  symbol,
  done,
  scale,
  trailing,
}: ReturnType<typeof outcomeLine> & { scale: number; trailing: boolean }) {
  return (
    <View
      importantForAccessibility="no-hide-descendants"
      style={[styles.answer, trailing && styles.answerTrailing]}
    >
      <SymbolView
        name={symbol}
        size={Math.round(17 * scale)}
        tintColor={done ? colors.accent : colors.secondaryLabel}
      />
      <Text
        color={done ? "accent" : "secondaryLabel"}
        style={styles.answerText}
        variant="subheadline"
        weight="600"
      >
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.s,
    paddingVertical: space.s,
    backgroundColor: colors.cell,
  },
  rowWide: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: space.xl,
  },
  copyWide: {
    minWidth: 0,
    flex: 1,
  },
  trailing: {
    width: metrics.trailingColumnWidth,
    justifyContent: "space-between",
    alignItems: "flex-end",
  },
  timeWide: {
    minHeight: 24,
    justifyContent: "center",
  },
  full: {
    width: "100%",
  },
  copy: {
    gap: 2,
  },
  sourceLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    marginBottom: space.xxs,
  },
  source: {
    minWidth: 0,
    flex: 1,
  },
  meta: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xxs,
    marginTop: space.xxs,
  },
  actions: {
    flexDirection: "row",
    gap: space.xs,
  },
  actionsStacked: {
    flexDirection: "column-reverse",
  },
  action: {
    flex: 1,
  },
  spent: {
    opacity: 0,
  },
  foot: {
    marginTop: 2 - space.s,
  },
  footButtons: {
    marginTop: space.s,
  },
  noteOverlay: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
    alignItems: "center",
    marginTop: space.xxs,
  },
  block: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    paddingHorizontal: space.m,
  },
  blockAnswer: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  answer: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
  },
  answerTrailing: {
    justifyContent: "flex-end",
  },
  answerText: {
    flexShrink: 1,
  },
});
