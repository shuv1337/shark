import {
  INBOX_UNFILED_PROJECT,
  type InboxNotificationDetailDto,
  type InboxNotificationPageDto,
  type InboxNotificationSummaryDto,
  type InboxProjectSummaryDto,
} from "@hark/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";
import { offlineProps, useOffline } from "../lib/connection";
import { ErrorText } from "./DashboardKit";
import { IconChevronDown, IconExternalLink } from "./icons";
import { NotificationNavigation } from "./NotificationNavigation";
import { focusRing, quietButton, rowButton } from "./ui";

// Project notification IDs and durable Inbox IDs are different. In particular,
// a webhook can be represented by an interaction in the history feed.
function Notification({
  item,
  onRead,
  onOpen,
  onClose,
  onMarkingChange,
}: {
  item: InboxNotificationSummaryDto;
  onRead: () => void;
  onOpen?: () => void;
  onClose?: () => void;
  onMarkingChange?: (marking: boolean) => void;
}) {
  const offline = useOffline();
  const [detail, setDetail] = useState<InboxNotificationDetailDto | null>(null);
  const body = detail?.body ?? null;
  const read = Boolean(detail?.readAt || item.readAt);
  const [busy, setBusy] = useState(Boolean(onClose));
  const [error, setError] = useState<string | null>(null);
  const detailId = useId();

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const { notification } = await api.getInboxNotification(item.id);
      setDetail(notification);
    } catch {
      setError("Couldn’t load this notification. Try again.");
    } finally {
      setBusy(false);
    }
  }, [item.id]);

  const reading = Boolean(onClose);
  useEffect(() => {
    if (reading) void load();
  }, [load, reading]);

  const toggle = () => {
    if (onOpen) onOpen();
    else if (body !== null) onClose?.();
    else void load();
  };

  const markRead = async () => {
    onMarkingChange?.(true);
    setBusy(true);
    setError(null);
    try {
      await api.markNotificationRead(item.id);
      onRead();
    } catch {
      setError("Couldn’t mark this notification as read. Try again.");
    } finally {
      setBusy(false);
      onMarkingChange?.(false);
    }
  };

  return (
    <li className="py-3" aria-busy={busy}>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-controls={body !== null ? detailId : undefined}
          aria-expanded={reading && body !== null}
          disabled={busy}
          {...offlineProps(offline && body === null)}
          className={`min-w-0 flex-1 rounded-lg text-left ${focusRing}`}
          onClick={toggle}
        >
          <span className="block truncate text-sm font-medium text-ink">{item.title}</span>
          <span className="block truncate text-xs text-ink-subtle">{item.sourceName}</span>
          {body === null ? (
            <span className="mt-1 block truncate text-sm text-ink-muted">{item.preview}</span>
          ) : null}
        </button>
        <button
          type="button"
          aria-label={read ? `${item.title} is read` : `Mark ${item.title} as read`}
          className={rowButton}
          disabled={busy || read}
          {...offlineProps(offline)}
          onClick={() => void markRead()}
        >
          {read ? "Read" : "Mark read"}
        </button>
      </div>
      {body !== null ? (
        <div id={detailId}>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm text-ink">{body}</p>
          {item.url && /^https?:\/\//i.test(item.url) ? (
            <a className={`${quietButton} mt-2`} href={item.url} rel="noreferrer" target="_blank">
              Open link <IconExternalLink className="size-4" />
            </a>
          ) : null}
        </div>
      ) : null}
      <ErrorText>
        {offline && reading && body === null ? "Reconnect to load this notification." : error}
      </ErrorText>
    </li>
  );
}

function UnreadProject({
  project,
  onRead,
  onOpen,
}: {
  project: InboxProjectSummaryDto;
  onRead: () => void;
  onOpen: (items: InboxNotificationSummaryDto[], id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const offline = useOffline();
  const listId = useId();
  const projectId = project.projectId ?? INBOX_UNFILED_PROJECT;
  const [page, setPage] = useState<InboxNotificationPageDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState<"older" | "refresh" | null>(null);
  const request = useRef(0);
  const depth = useRef(1);

  // A changed summary invalidates cursors. Rebuild the visible range from
  // the top, replacing it only once the previously opened pages are ready.
  const load = useCallback(
    async (prior: InboxNotificationPageDto | null) => {
      const mine = ++request.current;
      setLoading(true);
      setRetry(null);
      try {
        let next = await api.listUnreadNotifications(projectId, prior?.nextCursor ?? null);
        if (mine !== request.current) return;
        let pages = 1;
        if (prior) {
          next = { ...next, items: [...prior.items, ...next.items] };
          pages = depth.current + 1;
        } else {
          while (pages < depth.current && next.nextCursor) {
            const older = await api.listUnreadNotifications(projectId, next.nextCursor);
            if (mine !== request.current) return;
            next = { ...older, items: [...next.items, ...older.items] };
            pages++;
          }
        }
        depth.current = pages;
        setPage(next);
      } catch {
        if (mine === request.current) setRetry(prior ? "older" : "refresh");
      } finally {
        if (mine === request.current) setLoading(false);
      }
    },
    [projectId],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: revalidate when the unread count or newest arrival changes, not on unrelated pushes
  useEffect(() => {
    if (!expanded) return;
    void load(null);
    return () => {
      request.current++;
    };
  }, [expanded, load, project.unreadCount, project.latestAt]);

  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        {...offlineProps(offline && !expanded)}
        className={`flex w-full items-center gap-3 rounded-lg py-4 text-left hover:bg-accent-wash ${focusRing}`}
        onClick={() => {
          setExpanded(!expanded);
          setPage(null);
          depth.current = 1;
        }}
      >
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">
          {project.name}
        </span>
        <span className="rounded-full bg-accent-soft px-2.5 py-1 text-xs font-medium tabular-nums text-accent-text">
          {project.unreadCount} unread
        </span>
        <IconChevronDown className={`size-4 text-ink-subtle ${expanded ? "" : "-rotate-90"}`} />
      </button>
      {expanded ? (
        <div id={listId} className="mb-3 border-l-2 border-line pl-4">
          {page ? (
            <ul className="divide-y divide-line">
              {page.items.map((item) => (
                <Notification
                  key={item.id}
                  item={item}
                  onOpen={() => onOpen(page.items, item.id)}
                  onRead={onRead}
                />
              ))}
            </ul>
          ) : null}
          {loading ? (
            <p role="status" className="py-3 text-sm text-ink-subtle">
              Loading…
            </p>
          ) : null}
          {retry && !offline ? (
            <>
              <ErrorText>Couldn’t load notifications.</ErrorText>
              <button
                type="button"
                className={quietButton}
                onClick={() => void load(retry === "older" ? page : null)}
              >
                Try again
              </button>
            </>
          ) : null}
          {page?.items.length === 0 && !loading && !retry ? (
            <p className="text-sm text-ink-subtle">
              No unread notifications left in this project. Refresh to update the list.
            </p>
          ) : null}
          {page?.nextCursor && !retry ? (
            <button
              type="button"
              className={quietButton}
              disabled={loading}
              {...offlineProps(offline)}
              onClick={() => void load(page)}
            >
              Load older notifications
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function UnreadProjects({
  projects,
  bulkReadRevision,
  onRead,
  onReadingChange,
}: {
  projects: InboxProjectSummaryDto[];
  bulkReadRevision: number;
  onRead: () => void;
  onReadingChange: (reading: boolean) => void;
}) {
  const offline = useOffline();
  const [marking, setMarking] = useState(false);
  const [reader, setReader] = useState<{
    projectName: string;
    items: InboxNotificationSummaryDto[];
    id: string;
  } | null>(null);
  const reading = reader?.items.find((item) => item.id === reader.id);
  const close = () => {
    setReader(null);
    onReadingChange(false);
  };
  if (!reader && !projects.length) return null;

  return (
    <section className="mt-6" aria-label="Unread projects">
      {reader && reading ? (
        <NotificationNavigation
          ids={reader.items.map((item) => item.id)}
          id={reading.id}
          disabled={offline || marking}
          onOpen={(id) => setReader({ ...reader, id })}
          back={
            <button
              className={`${quietButton} min-w-0 max-w-full`}
              disabled={marking}
              type="button"
              onClick={close}
            >
              <span className="truncate">Back to {reader.projectName}</span>
            </button>
          }
        >
          <ul>
            <Notification
              // Reload the current detail after a bulk receipt without replacing the snapshot.
              key={`${reading.id}:${bulkReadRevision}`}
              item={reading}
              onClose={close}
              onMarkingChange={setMarking}
              onRead={() => {
                const readAt = new Date().toISOString();
                setReader(
                  (current) =>
                    current && {
                      ...current,
                      items: current.items.map((item) =>
                        item.id === reading.id ? { ...item, readAt } : item,
                      ),
                    },
                );
                onRead();
              }}
            />
          </ul>
        </NotificationNavigation>
      ) : null}
      <div hidden={Boolean(reader)}>
        <h2 className="text-base font-semibold text-ink">Projects</h2>
        <ul className="mt-2 divide-y divide-line border-y border-line">
          {projects.map((project) => (
            <UnreadProject
              key={project.projectId ?? INBOX_UNFILED_PROJECT}
              project={project}
              onOpen={(items, id) => {
                // The active summary can disappear as its last unread item is read.
                // Keep the reader above that summary so its navigation survives.
                setReader({
                  projectName: project.name,
                  items: [...new Map(items.map((item) => [item.id, item])).values()],
                  id,
                });
                onReadingChange(true);
              }}
              onRead={onRead}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}
