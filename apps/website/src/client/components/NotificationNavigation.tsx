import { type ReactNode, useRef } from "react";
import { IconChevronDown } from "./icons";
import { quietButton } from "./ui";

export function NotificationNavigation({
  ids,
  id,
  onOpen,
  children,
  back,
  disabled = false,
}: {
  ids: unknown;
  id: string;
  onOpen: (id: string) => void;
  children: ReactNode;
  back?: ReactNode;
  disabled?: boolean;
}) {
  const start = useRef<{ pointerId: number; x: number; y: number; at: number } | null>(null);
  const orderedIds =
    Array.isArray(ids) && ids.every((item) => typeof item === "string")
      ? [...new Set<string>(ids)]
      : [];
  const index = orderedIds.indexOf(id);
  const hasNeighbors = index >= 0 && orderedIds.length > 1;
  const previous = hasNeighbors ? orderedIds[index - 1] : undefined;
  const next = hasNeighbors ? orderedIds[index + 1] : undefined;

  return (
    <>
      {back || hasNeighbors ? (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          {back}
          {hasNeighbors ? (
            <nav aria-label="Notification navigation" className="ml-auto flex gap-1">
              <button
                aria-label="Previous notification"
                className={quietButton}
                disabled={disabled || !previous}
                onClick={() => previous && onOpen(previous)}
                type="button"
              >
                <IconChevronDown className="size-4 rotate-90" />
                Previous
              </button>
              <button
                aria-label="Next notification"
                className={quietButton}
                disabled={disabled || !next}
                onClick={() => next && onOpen(next)}
                type="button"
              >
                Next
                <IconChevronDown className="size-4 -rotate-90" />
              </button>
            </nav>
          ) : null}
        </div>
      ) : null}
      <div
        className={hasNeighbors ? "touch-pan-y touch-pinch-zoom" : undefined}
        onPointerCancel={() => {
          start.current = null;
        }}
        onPointerDown={(event) => {
          if (
            !hasNeighbors ||
            disabled ||
            event.pointerType !== "touch" ||
            !event.isPrimary ||
            event.clientX < 32 ||
            event.clientX > window.innerWidth - 32 ||
            (event.target instanceof Element && event.target.closest("a, button, input, textarea"))
          ) {
            start.current = null;
            return;
          }
          start.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            at: event.timeStamp,
          };
        }}
        onPointerUp={(event) => {
          const from = start.current;
          start.current = null;
          if (
            !from ||
            disabled ||
            from.pointerId !== event.pointerId ||
            event.timeStamp - from.at > 700
          )
            return;
          const dx = event.clientX - from.x;
          const dy = event.clientY - from.y;
          if (Math.abs(dx) < 64 || Math.abs(dx) < 2 * Math.abs(dy)) return;
          const target = dx < 0 ? next : previous;
          if (target) onOpen(target);
        }}
      >
        {children}
      </div>
    </>
  );
}
