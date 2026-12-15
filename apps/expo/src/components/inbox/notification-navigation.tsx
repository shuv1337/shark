import { Stack } from "expo-router";
import { useRef } from "react";
import { type GestureResponderEvent, useWindowDimensions, type ViewProps } from "react-native";
import { notificationNeighbors, notificationSwipe } from "../../lib/notification-navigation";

export type NotificationTouchHandlers = Pick<
  ViewProps,
  "onTouchStart" | "onTouchMove" | "onTouchCancel" | "onTouchEnd"
>;

export function useNotificationNavigation(
  id: string,
  snapshot: string | undefined,
  open: (id: string) => void,
  enabled: boolean,
  disabled = false,
) {
  const neighbors = enabled ? notificationNeighbors(snapshot, id) : null;
  const { width } = useWindowDimensions();
  const start = useRef<{ x: number; y: number; at: number } | null>(null);

  // Apply these handlers only to non-interactive content. Observe the touch
  // stream while leaving the ScrollView and native edge gesture in control.
  const touchHandlers: NotificationTouchHandlers | undefined =
    neighbors && !disabled
      ? {
          onTouchStart({ nativeEvent }: GestureResponderEvent) {
            start.current =
              nativeEvent.touches.length === 1
                ? { x: nativeEvent.pageX, y: nativeEvent.pageY, at: nativeEvent.timestamp }
                : null;
          },
          onTouchMove({ nativeEvent }: GestureResponderEvent) {
            if (!start.current) return;
            const dy = Math.abs(nativeEvent.pageY - start.current.y);
            if (dy > 24 && dy >= Math.abs(nativeEvent.pageX - start.current.x))
              start.current = null;
          },
          onTouchCancel() {
            start.current = null;
          },
          onTouchEnd({ nativeEvent }: GestureResponderEvent) {
            const from = start.current;
            start.current = null;
            if (!from || nativeEvent.timestamp - from.at > 700) return;
            const direction = notificationSwipe(
              from.x,
              width,
              nativeEvent.pageX - from.x,
              nativeEvent.pageY - from.y,
            );
            const target = direction && neighbors[direction];
            if (target) open(target);
          },
        }
      : undefined;

  return {
    touchHandlers,
    // The native header inspects its direct children, including array entries.
    buttons: neighbors
      ? [
          <Stack.Toolbar.Button
            key="previous"
            accessibilityLabel="Previous Notification"
            disabled={disabled || !neighbors.previous}
            icon="chevron.up"
            onPress={() => neighbors.previous && open(neighbors.previous)}
          />,
          <Stack.Toolbar.Button
            key="next"
            accessibilityLabel="Next Notification"
            disabled={disabled || !neighbors.next}
            icon="chevron.down"
            onPress={() => neighbors.next && open(neighbors.next)}
          />,
        ]
      : null,
  };
}
