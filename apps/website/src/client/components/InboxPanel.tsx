import {
  INBOX_FILTERS,
  type InboxDetailDto,
  type InboxFilter,
  type InboxItemDto,
  type InboxItemEventDto,
  type InboxProjectsDto,
  isInboxItemActive,
  isInboxItemDeliveryFailure,
} from "@hark/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { ApiRequestError, api } from "../lib/api";
import { isOffline, offlineProps, subscribeToReconnect, useOffline } from "../lib/connection";
import { refreshInboxCounts, useNavCounts } from "../lib/counts";
import { subscribeToInboxUpdates } from "../lib/inboxUpdates";
import { ActivityLogSection } from "./ActivityLog";
import { useConfirm } from "./ConfirmDialog";
import { EmptyState, ErrorText, InlineCode, SkeletonList } from "./DashboardKit";
import { IconCheck, IconChevronDown, IconExternalLink } from "./icons";
import { NotificationNavigation } from "./NotificationNavigation";
import { UnreadProjects } from "./UnreadProjects";
import { focusRing, quietButton, rowButton, secondaryButton } from "./ui";

/**
 * The inbox: notifications, interactions and Live Activities, newest first.
 *
 * Activity is a filter rather than a page of its own — it answers the
 * same question ("what has my agent sent?") one level lower, at the delivery
 * attempt. Selecting it swaps the list for the webhook delivery log.
 */
type InboxView = InboxFilter | "unread" | "activity";

const INBOX_VIEWS: InboxView[] = [
  "all",
  "unread",
  ...INBOX_FILTERS.filter((f) => f !== "all"),
  "activity",
];

function initialView(key: string): InboxView {
  try {
    return localStorage.getItem(key) === "unread" ? "unread" : "all";
  } catch {
    return "all";
  }
}

const VIEW_LABELS: Record<InboxView, string> = {
  all: "All",
  unread: "Unread",
  needs_action: "Needs action",
  active: "Active",
  failed: "Failed",
  notifications: "Notifications",
  activity: "Activity",
};

/** What an empty list of each kind means, and what to do about it. */
const EMPTY_COPY: Record<InboxFilter, { title: string; body: React.ReactNode }> = {
  all: {
    title: "Nothing yet",
    body: (
      <>
        Send one from your terminal: <InlineCode>sharkctl notify "Deploy finished"</InlineCode>, or
        POST to a service webhook. Everything SHark delivers lands here.
      </>
    ),
  },
  needs_action: {
    title: "Nothing needs you",
    body: "Approvals and questions from your agents appear here until you answer them from a registered iPhone or the macOS menu bar app.",
  },
  active: {
    title: "Nothing in flight",
    body: "Live Activities and pending requests show here while they are still running.",
  },
  failed: {
    title: "No failed deliveries",
    body: "A notification that no device accepted shows here with the reason, so you can re-register a device or fix the webhook.",
  },
  notifications: {
    title: "No notifications yet",
    body: (
      <>
        Plain notifications — no buttons, no response — appear here. Try{" "}
        <InlineCode>sharkctl notify "Build green"</InlineCode>.
      </>
    ),
  },
};

export function InboxPanel({
  userId,
  active = true,
  children,
}: {
  userId: string;
  active?: boolean;
  children?: React.ReactNode;
}) {
  const preference = `hark.inbox.filter.${userId}`;
  const [view, setView] = useState<InboxView>(() => initialView(preference));
  const unread = view === "unread";
  const [readingProject, setReadingProject] = useState(false);
  const [bulkReadRevision, setBulkReadRevision] = useState(0);
  const [projects, setProjects] = useState<InboxProjectsDto | null>(null);
  const [confirmedEmpty, setConfirmedEmpty] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const selectView = (next: InboxView) => {
    if (next === view) return;
    setView(next);
    setReadingProject(false);
    try {
      localStorage.setItem(preference, next === "unread" ? "unread" : "all");
    } catch {
      // Browsers can block storage. The current view remains usable.
    }
  };
  const [items, setItems] = useState<InboxItemDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [unresolvedCount, setUnresolvedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingRead, setMarkingRead] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRequest = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const filter: InboxFilter | null =
    view === "activity" ? null : view === "unread" ? "needs_action" : view;
  // The filter remains usable offline. Read receipts require a connection.
  const offline = useOffline();
  const { inboxUnread } = useNavCounts(userId);
  const { confirm, dialog } = useConfirm(active);

  const load = useCallback(
    async (cursor?: string | null, initial = false) => {
      if (!filter) return;
      const request = ++listRequest.current;
      setLoading(initial);
      setRefreshing(!cursor && !initial);
      setLoadingMore(Boolean(cursor));
      try {
        // The history cursor says nothing about unread projects. Read their
        // complete summary alongside open requests, even the already-read ones.
        const [result, summary] = await Promise.allSettled([
          api.listInbox(filter, cursor),
          unread && !cursor ? api.listInboxProjects() : null,
        ]);
        if (request !== listRequest.current) return;
        // Only a complete snapshot can establish zero. Keep a verified
        // snapshot mounted while refreshing or showing last-loaded data offline.
        if (unread && !cursor) {
          if (result.status === "fulfilled" && summary.status === "fulfilled") {
            const page = result.value;
            setConfirmedEmpty(
              summary.value?.totalUnread === 0 &&
                !page.unresolvedCount &&
                !page.items.length &&
                !page.nextCursor,
            );
          } else if (!isOffline()) {
            setConfirmedEmpty(false);
          }
        }
        // Paging requests does not refresh projects. Only a new summary
        // can clear its own failure or replace the last known project list.
        if (summary.status === "rejected") {
          setProjectError(
            summary.reason instanceof Error ? summary.reason.message : "Could not load projects",
          );
        } else if (summary.value) {
          setProjects(summary.value);
          setProjectError(null);
        }
        if (result.status === "rejected") throw result.reason;
        const page = result.value;
        setItems((current) => (cursor ? [...current, ...page.items] : page.items));
        setNextCursor(page.nextCursor);
        setUnresolvedCount(page.unresolvedCount);
        setError(null);
      } catch (reason) {
        if (request !== listRequest.current) return;
        setError(reason instanceof Error ? reason.message : "Could not load your inbox");
      } finally {
        if (request === listRequest.current) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [filter, unread],
  );

  // The shell stays subscribed across navigation. Recheck on Inbox entry
  // because every visible row can be read while older items are still unread.
  useEffect(() => {
    if (active) void refreshInboxCounts("entry");
  }, [active]);

  const currentLoad = useRef<typeof load | null>(null);
  useEffect(() => {
    currentLoad.current = load;
    setItems([]);
    setProjects(null);
    setConfirmedEmpty(false);
    setProjectError(null);
    setUnresolvedCount(0);
    setError(null);
    setNextCursor(null);
    void load(undefined, true);
    return () => {
      currentLoad.current = null;
      listRequest.current++;
    };
  }, [load]);

  const covered = useRef(false);
  useEffect(() => {
    if (!active) {
      covered.current = true;
      return;
    }
    if (covered.current) {
      covered.current = false;
      void load();
    }
    return subscribeToInboxUpdates(() => void load());
  }, [active, load]);

  // subscribeToInboxUpdates already reloads on reconnect. Clear the errors
  // hidden by the offline banner while that request is in flight.
  useEffect(
    () =>
      subscribeToReconnect(() => {
        setError(null);
        setProjectError(null);
      }),
    [],
  );

  const loadMore = async () => {
    if (!nextCursor || loading || refreshing || loadingMore) return;
    await load(nextCursor);
  };

  const markAllRead = async () => {
    if (markingRead || dialog || isOffline()) return;
    const confirmed = await confirm({
      title: "Mark the entire Inbox as read?",
      message:
        "This includes notifications, interactions and Live Activities across all projects and Other, even outside this filter. Pending requests will stay open.",
      confirmLabel: "Mark all as read",
    });
    if (!confirmed || !activeRef.current || !currentLoad.current || isOffline()) return;
    setMarkingRead(true);
    try {
      await api.markAllInboxRead();
      setBulkReadRevision((revision) => revision + 1);
      // The shared badge outlives this panel. Reload only the currently mounted list.
      await Promise.all([
        activeRef.current ? currentLoad.current?.() : undefined,
        refreshInboxCounts(),
      ]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not mark the inbox as read");
    } finally {
      setMarkingRead(false);
    }
  };

  const visibleProjects = projects?.projects.filter((project) => project.unreadCount > 0) ?? [];
  const hasUnread =
    inboxUnread > 0 || items.some((item) => !item.readAt) || visibleProjects.length > 0;
  const noUnreadRows = unread && !items.length && !unresolvedCount && !visibleProjects.length;
  const inboxZero = noUnreadRows && confirmedEmpty && !readingProject;
  const empty = filter ? EMPTY_COPY[filter] : null;
  const navigationIds = [...new Set(items.map((item) => item.id))];

  return (
    <section aria-labelledby="inbox-heading">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-semibold" id="inbox-heading">
              Inbox
            </h1>
            {unresolvedCount > 0 ? (
              <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent-text">
                {unresolvedCount} waiting
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-ink-subtle">
            {unread
              ? "Open requests and projects with unread notifications."
              : "Complete notification, interaction, and Live Activity history."}
          </p>
        </div>
        {filter ? (
          <div className="flex items-center gap-2">
            {hasUnread ? (
              <button
                className={quietButton}
                disabled={markingRead || !!dialog}
                onClick={() => void markAllRead()}
                type="button"
                {...offlineProps(offline)}
              >
                {markingRead ? "Marking…" : "Mark all read"}
              </button>
            ) : null}
            <button
              className={rowButton}
              disabled={refreshing}
              onClick={() => void load()}
              type="button"
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        ) : null}
      </div>

      {/*
       * `min-w-0` is load-bearing: the UA stylesheet gives `fieldset` a
       * `min-inline-size: min-content`, which `overflow-x-auto` alone cannot
       * clear. Without it the chips set a min-content floor on the whole
       * page, widening the layout viewport until the fixed tab bar overhangs
       * the screen on a phone.
       */}
      <fieldset className="mt-5 flex min-w-0 gap-2 overflow-x-auto pb-1">
        <legend className="sr-only">Inbox filters</legend>
        {INBOX_VIEWS.map((value) => {
          const selected = value === view;
          return (
            <button
              aria-pressed={selected}
              className={`shrink-0 rounded-full px-3 py-1.5 text-xs transition-colors ${focusRing} ${
                selected
                  ? "bg-accent font-semibold text-on-accent"
                  : "border border-line bg-surface font-medium text-ink-muted hover:bg-surface-hover hover:text-ink"
              }`}
              key={value}
              onClick={() => selectView(value)}
              type="button"
            >
              {VIEW_LABELS[value]}
            </button>
          );
        })}
      </fieldset>

      {active && view === "activity" ? <ActivityLogSection /> : null}

      {filter ? (
        <>
          {/* Offline, the shell's banner says it; a red box here would claim
              the list on screen is wrong, which it is not. */}
          {error && !offline ? (
            <p
              className="mt-4 rounded-xl border border-danger-line bg-danger-soft px-4 py-3 text-sm text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {loading ? (
            <SkeletonList
              className="mt-4"
              label="Loading your inbox"
              rowClassName="h-20"
              rows={4}
            />
          ) : null}
          {noUnreadRows && offline && !loading && !confirmedEmpty ? (
            <p className="mt-6 text-sm text-ink-muted">
              Reconnect to check unread projects and pending requests.
            </p>
          ) : null}
          {inboxZero ? (
            <div className="mx-auto flex max-w-sm flex-col items-center px-6 py-14 text-center">
              <span className="mb-4 grid size-12 place-items-center rounded-full bg-accent-soft text-accent-text">
                <IconCheck className="size-6" />
              </span>
              <div role="status">
                <h2 className="text-xl font-semibold tracking-tight text-ink">Inbox Zero</h2>
                <p className="mt-1.5 text-sm text-ink-muted">
                  No unread project notifications or pending requests.
                </p>
              </div>
              <button
                type="button"
                className={`${secondaryButton} mt-5`}
                onClick={() => selectView("all")}
              >
                Show all
              </button>
            </div>
          ) : null}
          {!unread && !loading && !error && items.length === 0 && empty ? (
            <div className="mt-4">
              <EmptyState title={empty.title}>{empty.body}</EmptyState>
            </div>
          ) : null}
          {unread && items.length > 0 ? (
            <h2 className="mt-6 text-base font-semibold text-ink">Needs You</h2>
          ) : null}
          {items.length > 0 ? (
            <ol className="mt-4 divide-y divide-line border-y border-line">
              {items.map((item) => (
                <li key={item.id}>
                  <InboxRow item={item} navigationIds={navigationIds} to={inboxItemPath(item.id)} />
                </li>
              ))}
            </ol>
          ) : null}
          {nextCursor ? (
            <button
              className={`${secondaryButton} mt-4 w-full`}
              disabled={loading || refreshing || loadingMore}
              onClick={() => void loadMore()}
              type="button"
            >
              {loadingMore ? "Loading…" : "Load older"}
            </button>
          ) : null}
          {unread && projectError && !offline ? (
            <p
              role="alert"
              className="mt-4 rounded-xl border border-danger-line bg-danger-soft px-4 py-3 text-sm text-danger"
            >
              {projectError}
            </p>
          ) : null}
          {unread ? (
            <UnreadProjects
              projects={visibleProjects}
              bulkReadRevision={bulkReadRevision}
              onReadingChange={setReadingProject}
              onRead={() => {
                void currentLoad.current?.();
                void refreshInboxCounts();
              }}
            />
          ) : null}
        </>
      ) : null}
      {dialog}
      {active && !unread ? children : null}
    </section>
  );
}

/** Inbox item ids carry colons (`ibox:event:…`), so they need encoding. */
export function inboxItemPath(id: string): string {
  return `/inbox/${encodeURIComponent(id)}`;
}

export function InboxRow({
  item,
  to,
  navigationIds,
}: {
  item: InboxItemDto;
  to: string;
  navigationIds?: string[];
}) {
  return (
    <Link
      className={`group flex w-full items-start gap-3 rounded-lg py-4 text-left transition-colors hover:bg-accent-wash ${focusRing}`}
      state={navigationIds ? { navigationIds } : undefined}
      to={to}
    >
      <InboxAvatar item={item} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-4">
          <span className="truncate text-sm font-semibold text-ink">{item.title}</span>
          <time
            className="shrink-0 text-xs text-ink-faint"
            dateTime={item.occurredAt}
            title={new Date(item.occurredAt).toLocaleString()}
          >
            {formatInboxTime(item.occurredAt)}
          </time>
        </span>
        <span className="mt-0.5 block truncate text-xs text-ink-subtle">
          {item.sourceName} · {inboxKindLabel(item.kind)}
        </span>
        <span className="mt-1 block overflow-hidden text-sm leading-5 text-ink-muted [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]">
          {item.body}
        </span>
        <span className="mt-1.5 flex items-center gap-1.5 text-[11px] text-ink-faint">
          <span className={`size-1.5 rounded-full ${inboxStateDot(item)}`} aria-hidden="true" />
          {inboxStateLabel(item)}
        </span>
      </span>
      <IconChevronDown className="mt-6 size-4 shrink-0 -rotate-90 text-ink-disabled transition-transform group-hover:translate-x-0.5 group-hover:text-accent-text" />
    </Link>
  );
}

function InboxAvatar({ item }: { item: InboxItemDto }) {
  return (
    <span className="relative mt-0.5 size-9 shrink-0">
      {item.sourceImageUrl ? (
        <img
          alt=""
          className="size-9 rounded-full border border-media-line object-cover"
          referrerPolicy="no-referrer"
          src={item.sourceImageUrl}
        />
      ) : (
        <span className="grid size-9 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent-text">
          {item.sourceName.slice(0, 1).toUpperCase()}
        </span>
      )}
      {!item.readAt ? (
        <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-paper bg-accent">
          <span className="sr-only">Unread</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * One inbox item as a page of its own at `/inbox/:id`: linkable from a push,
 * reloadable, and dismissed with the browser's own back button rather than a
 * modal's close control.
 */
export function InboxDetailView({ id }: { id: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationIds: unknown = location.state?.navigationIds;
  const [locked, setLocked] = useState(false);

  return (
    <NotificationNavigation
      id={id}
      ids={navigationIds}
      disabled={locked}
      onOpen={(next) => {
        void navigate(inboxItemPath(next), { replace: true, state: location.state });
        window.scrollTo(0, 0);
      }}
      back={
        <button
          className={`${quietButton} -ml-3`}
          onClick={() => {
            if (location.key === "default") void navigate("/inbox");
            else void navigate(-1);
          }}
          type="button"
        >
          <IconChevronDown className="size-4 rotate-90" />
          Inbox
        </button>
      }
    >
      <InboxDetailItem key={id} id={id} onLock={setLocked} />
    </NotificationNavigation>
  );
}

function InboxDetailItem({ id, onLock }: { id: string; onLock: (locked: boolean) => void }) {
  const [detail, setDetail] = useState<InboxDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [dismissing, setDismissing] = useState(false);
  const { confirm, dialog } = useConfirm();
  const offline = useOffline();

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const value = await api.getInboxItem(id);
        if (!current) return;
        setDetail(value);
        setError(null);
        // Opening an item is reading it, so the badge drops as soon as the
        // server agrees it has been read.
        if (!value.item.readAt) {
          void api
            .markInboxItemRead(id)
            .then(() => refreshInboxCounts())
            .catch(() => {});
        }
      } catch (reason) {
        if (current)
          setError(reason instanceof Error ? reason.message : "Could not load this notification");
      } finally {
        if (current) setLoading(false);
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [id]);

  useEffect(() => {
    onLock(!!dialog || dismissing);
    return () => onLock(false);
  }, [dialog, dismissing, onLock]);

  const dismiss = async (interactionId: string) => {
    const confirmed = await confirm({
      title: "Dismiss this request",
      message: "The agent will see it as canceled. This cannot be undone.",
      confirmLabel: "Dismiss",
      destructive: true,
    });
    if (!confirmed) return;
    setDismissing(true);
    try {
      await api.dismissInteraction(interactionId);
    } catch (reason) {
      // A 409 means it already resolved elsewhere; the reload below shows the outcome.
      if (!(reason instanceof ApiRequestError && reason.status === 409)) {
        setError(reason instanceof Error ? reason.message : "Could not dismiss this request");
        setDismissing(false);
        return;
      }
    }
    try {
      setDetail(await api.getInboxItem(id));
    } catch {
      // The item stays on screen in its last known state.
    }
    void refreshInboxCounts();
    setDismissing(false);
  };

  return (
    <>
      {loading && !detail ? (
        <SkeletonList label="Loading this notification" rowClassName="h-16" rows={4} />
      ) : null}
      {/*
       * Offline with nothing cached is not the same as a notification that
       * does not exist. Saying "not available" and printing "Failed to fetch"
       * would tell the operator their item is gone when it is only out of
       * reach, so this says what is actually true and offers the way back.
       */}
      {error && !detail && offline ? (
        <div>
          <h1 className="text-[28px] leading-[1.15] font-medium tracking-[-0.015em] text-ink">
            This notification has not loaded yet
          </h1>
          <p className="mt-2 max-w-[30rem] text-ink-muted">
            You're offline, so SHark could not fetch it. It will open when you're back online.
          </p>
          <Link className={`${secondaryButton} mt-6 h-11`} to="/inbox">
            Back to the inbox
          </Link>
        </div>
      ) : null}
      {error && !detail && !offline ? (
        <div>
          <h1 className="text-[28px] leading-[1.15] font-medium tracking-[-0.015em] text-ink">
            This notification is not available
          </h1>
          <p className="mt-2 max-w-[30rem] text-ink-muted">{error}</p>
          <Link className={`${secondaryButton} mt-6 h-11`} to="/inbox">
            Back to the inbox
          </Link>
        </div>
      ) : null}
      {detail ? (
        <>
          <InboxDetailContent
            detail={detail}
            dismissing={dismissing}
            onDismiss={(interactionId) => void dismiss(interactionId)}
          />
          <ErrorText>{offline ? null : error}</ErrorText>
        </>
      ) : null}
      {dialog}
    </>
  );
}

export function InboxDetailContent({
  detail,
  dismissing = false,
  onDismiss,
}: {
  detail: InboxDetailDto;
  dismissing?: boolean;
  onDismiss?: (interactionId: string) => void;
}) {
  const { item } = detail;
  const offline = useOffline();
  return (
    <div>
      <div className="flex items-center gap-3">
        <InboxAvatar item={{ ...item, readAt: item.readAt ?? item.updatedAt }} />
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{item.sourceName}</p>
          <time className="block text-xs text-ink-faint" dateTime={item.occurredAt}>
            {formatInboxDateTime(item.occurredAt)}
          </time>
        </div>
      </div>

      <h1 className="mt-6 text-2xl leading-tight font-semibold">{item.title}</h1>
      <p className="mt-3 whitespace-pre-wrap text-base leading-7 text-ink-muted">{item.body}</p>

      {item.imageUrl ? (
        <img
          alt=""
          className="mt-6 max-h-80 w-full rounded-xl border border-media-line object-cover"
          referrerPolicy="no-referrer"
          src={item.imageUrl}
        />
      ) : null}
      {item.url ? (
        <a
          className={`${secondaryButton} mt-5 text-accent-text`}
          href={item.url}
          rel="noreferrer"
          target="_blank"
        >
          Open link
          <IconExternalLink className="size-4" />
        </a>
      ) : null}

      {item.action ? (
        <div className="mt-6 rounded-xl border border-danger-line bg-danger-soft px-4 py-4">
          <p className="text-sm font-semibold text-danger">Needs your response</p>
          <p className="mt-1 text-sm leading-5 text-ink-muted">
            Respond from a registered iPhone or the macOS menu bar app so the reply comes from a
            signed device.
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-ink-faint">
              Expires {formatInboxDateTime(item.action.expiresAt)}
            </p>
            {onDismiss ? (
              <button
                className={`${rowButton} bg-surface`}
                disabled={dismissing}
                onClick={() => {
                  if (item.action) onDismiss(item.action.interactionId);
                }}
                type="button"
                {...offlineProps(offline)}
              >
                {dismissing ? "Dismissing…" : "Dismiss"}
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="mt-6 rounded-xl border border-line bg-surface-muted px-4 py-4">
          <p className="text-sm font-medium text-ink-muted">Status</p>
          <p className="mt-1 text-sm font-semibold">{item.result ?? item.status}</p>
          <p className="mt-1 text-xs text-ink-faint">
            Accepted {item.accepted}
            {item.failed ? ` · Failed ${item.failed}` : ""}
          </p>
        </div>
      )}

      <div className="mt-8">
        <h2 className="text-sm font-semibold">Timeline</h2>
        {detail.events.length === 0 ? (
          <p className="mt-3 text-sm text-ink-faint">No timeline events recorded.</p>
        ) : (
          <ol className="mt-4">
            {detail.events.map((event, index) => (
              <InboxTimelineEvent
                event={event}
                isLast={index === detail.events.length - 1}
                key={event.id}
              />
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

function InboxTimelineEvent({ event, isLast }: { event: InboxItemEventDto; isLast: boolean }) {
  return (
    <li className="flex gap-3">
      <span className="flex w-3 shrink-0 flex-col items-center">
        <span className="mt-1.5 size-2 rounded-full bg-accent" />
        {!isLast ? <span className="mt-1 min-h-9 w-px flex-1 bg-line" /> : null}
      </span>
      <span className={isLast ? "pb-0" : "pb-5"}>
        <span className="block text-sm font-medium">
          {event.result ?? inboxTimelineLabel(event.kind)}
        </span>
        {event.detail ? (
          <span className="mt-0.5 block text-sm leading-5 text-ink-muted">{event.detail}</span>
        ) : null}
        <time className="mt-1 block text-xs text-ink-faint" dateTime={event.occurredAt}>
          {formatInboxDateTime(event.occurredAt)}
        </time>
      </span>
    </li>
  );
}

export function inboxKindLabel(kind: InboxItemDto["kind"]) {
  if (kind === "live_activity") return "Live Activity";
  if (kind === "interaction") return "Interaction";
  return "Notification";
}

export function inboxStateLabel(item: InboxItemDto) {
  return item.needsAction ? "Needs action" : (item.result ?? item.status);
}

export function inboxStateDot(item: InboxItemDto) {
  if (item.needsAction) return "bg-accent";
  if (isInboxItemDeliveryFailure(item)) return "bg-danger-strong";
  if (isInboxItemActive(item)) return "bg-info";
  return "bg-idle";
}

function formatInboxTime(value: string) {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function formatInboxDateTime(value: string) {
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function inboxTimelineLabel(kind: string) {
  return kind
    .split("_")
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}
