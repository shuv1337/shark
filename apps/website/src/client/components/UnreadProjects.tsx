import {
  INBOX_UNFILED_PROJECT,
  type InboxNotificationPageDto,
  type InboxNotificationSummaryDto,
  type InboxProjectSummaryDto,
} from "@hark/contracts";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { offlineProps, useOffline } from "../lib/connection";
import { ErrorText } from "./DashboardKit";
import { IconChevronDown } from "./icons";
import { focusRing, quietButton, rowButton } from "./ui";

// Project notification IDs and durable Inbox IDs are different. In particular,
// a webhook can be represented by an interaction in the history feed.
function Notification({ item, onRead }: { item: InboxNotificationSummaryDto; onRead: () => void }) {
  const offline = useOffline();
  const [body, setBody] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const toggle = async () => {
    if (body !== null) {
      setBody(null);
      return;
    }
    setBusy(true);
    setError(false);
    try {
      const { notification } = await api.getInboxNotification(item.id);
      setBody(notification.body);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  const markRead = async () => {
    setBusy(true);
    setError(false);
    try {
      await api.markNotificationRead(item.id);
      onRead();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="py-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-expanded={body !== null}
          disabled={busy}
          className={`min-w-0 flex-1 rounded-lg text-left ${focusRing}`}
          onClick={() => void toggle()}
        >
          <span className="block truncate text-sm font-medium text-ink">{item.title}</span>
          <span className="block truncate text-xs text-ink-subtle">{item.sourceName}</span>
          {body === null ? (
            <span className="mt-1 block truncate text-sm text-ink-muted">{item.preview}</span>
          ) : null}
        </button>
        <button
          type="button"
          className={rowButton}
          disabled={busy}
          {...offlineProps(offline)}
          onClick={() => void markRead()}
        >
          Mark read
        </button>
      </div>
      {body !== null ? (
        <p className="mt-2 whitespace-pre-wrap break-words text-sm text-ink">{body}</p>
      ) : null}
      <ErrorText>
        {error && !offline ? "Couldn’t update this notification. Try again." : null}
      </ErrorText>
    </li>
  );
}

function UnreadProject({
  project,
  onRead,
}: {
  project: InboxProjectSummaryDto;
  onRead: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<InboxNotificationPageDto | null>(null);
  const [older, setOlder] = useState<{ project: InboxProjectSummaryDto; cursor: string } | null>(
    null,
  );
  const cursor = older?.project === project ? older.cursor : null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  // A new summary after a push or a read invalidates the expanded page too.
  // Fetch only expanded projects, never one request per project on entry.
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setLoading(true);
    setError(false);
    void api
      .listUnreadNotifications(project.projectId ?? INBOX_UNFILED_PROJECT, cursor)
      .then((next) => {
        if (!current) return;
        setPage((prior) =>
          cursor && prior ? { ...next, items: [...prior.items, ...next.items] } : next,
        );
      })
      .catch(() => {
        if (current) setError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [expanded, project, cursor]);

  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        className={`flex w-full items-center gap-3 rounded-lg py-4 text-left hover:bg-accent-wash ${focusRing}`}
        onClick={() => {
          setExpanded(!expanded);
          setPage(null);
          setOlder(null);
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
        <div className="mb-3 border-l-2 border-line pl-4">
          {page ? (
            <ul className="divide-y divide-line">
              {page.items.map((item) => (
                <Notification key={item.id} item={item} onRead={onRead} />
              ))}
            </ul>
          ) : null}
          {loading ? <p className="py-3 text-sm text-ink-subtle">Loading…</p> : null}
          {error ? <ErrorText>Couldn’t load notifications. Refresh to try again.</ErrorText> : null}
          {page?.items.length === 0 && !loading ? (
            <p className="text-sm text-ink-subtle">
              No unread notifications left in this project. Refresh to update the list.
            </p>
          ) : null}
          {page?.nextCursor && !error ? (
            <button
              type="button"
              className={quietButton}
              disabled={loading}
              onClick={() => page.nextCursor && setOlder({ project, cursor: page.nextCursor })}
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
  onRead,
}: {
  projects: InboxProjectSummaryDto[];
  onRead: () => void;
}) {
  return (
    <section className="mt-6" aria-label="Unread projects">
      <h2 className="text-base font-semibold text-ink">Projects</h2>
      <ul className="mt-2 divide-y divide-line border-y border-line">
        {projects.map((project) => (
          <UnreadProject
            key={project.projectId ?? INBOX_UNFILED_PROJECT}
            project={project}
            onRead={onRead}
          />
        ))}
      </ul>
    </section>
  );
}
