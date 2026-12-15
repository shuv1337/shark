// @vitest-environment happy-dom
import type {
  InboxItemDto,
  InboxNotificationSummaryDto,
  InboxPageDto,
  InboxProjectsDto,
} from "@hark/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { refreshInboxCounts, resetNavCounts, useNavCounts } from "../lib/counts";
import { InboxPanel } from "./InboxPanel";

vi.mock("../lib/api", () => ({
  api: {
    listInbox: vi.fn(),
    listInboxProjects: vi.fn(),
    listUnreadNotifications: vi.fn(),
    getInboxNotification: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllInboxRead: vi.fn(),
    getBoard: async () => ({ waiting: [] }),
    getInboxCounts: vi.fn(async () => ({ unread: 0, needsAction: 0 })),
  },
}));

const item: InboxItemDto = {
  id: "ibox:event:synthetic",
  kind: "notification",
  sourceName: "Synthetic source",
  sourceImageUrl: null,
  title: "Original notification",
  body: "Synthetic notification body",
  imageUrl: null,
  url: null,
  status: "accepted",
  result: "Accepted",
  accepted: 1,
  failed: 0,
  needsAction: false,
  readAt: null,
  occurredAt: "2026-07-30T19:00:00.000Z",
  updatedAt: "2026-07-30T19:00:00.000Z",
  action: null,
};

const page = (items = [item], nextCursor: string | null = null): InboxPageDto => ({
  items,
  nextCursor,
  unresolvedCount: 0,
});

function project(id: string | null, unreadCount: number) {
  return {
    projectId: id,
    name: id ?? "Other",
    unreadCount,
    totalCount: 3,
    latestTitle: "Read preview",
    latestPreview: null,
    latestAt: null,
  };
}

const notification: InboxNotificationSummaryDto = {
  id: "event:notice",
  origin: "event",
  projectId: null,
  projectName: null,
  title: "Notice",
  sourceName: "Agent",
  sourceImageUrl: null,
  createdAt: item.occurredAt,
  preview: "Preview",
  readAt: null,
  url: null,
  bodyFormat: "text",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function Badge({ userId }: { userId: string }) {
  return <p data-testid="badge">{useNavCounts(userId).inboxUnread}</p>;
}

describe("live inbox refresh", () => {
  let container: HTMLDivElement;
  let root: Root;
  let worker: EventTarget;

  const findButton = (label: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent === label);
  const button = (label: string) => {
    const result = findButton(label);
    if (!result) throw new Error(`Missing button: ${label}`);
    return result;
  };
  const push = async () => {
    await act(async () => {
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "hark:inbox-updated" } }));
    });
  };
  const mount = async (userId = "usr_a") => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/inbox"]}>
          <InboxPanel key={userId} userId={userId} />
          <Badge userId={userId} />
        </MemoryRouter>,
      ),
    );
  };

  beforeEach(() => {
    vi.useFakeTimers();
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key),
      setItem: (key: string, value: string) => saved.set(key, value),
    });
    vi.mocked(api.listInboxProjects)
      .mockReset()
      .mockResolvedValue({ projects: [], totalUnread: 0 });
    vi.mocked(api.listUnreadNotifications).mockReset();
    vi.mocked(api.markNotificationRead).mockReset();
    vi.mocked(api.markAllInboxRead).mockReset();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    worker = new EventTarget();
    vi.stubGlobal("navigator", { serviceWorker: worker });
    vi.mocked(api.listInbox).mockReset().mockResolvedValue(page());
    vi.mocked(api.getInboxCounts).mockReset().mockResolvedValue({ unread: 3, needsAction: 1 });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    resetNavCounts();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fetches and renders the newest inbox when a worker push message arrives", async () => {
    await mount();
    expect(container.textContent).toContain("Original notification");
    const newest = { ...item, id: "ibox:event:new", title: "New push notification" };
    vi.mocked(api.listInbox).mockResolvedValue({ ...page([newest, item]), unresolvedCount: 2 });

    await push();

    expect(api.listInbox).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("New push notification");
    expect(container.textContent).toContain("2 waiting");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(api.listInbox).toHaveBeenCalledTimes(3);
  });

  it.each(["success", "error"])(
    "ignores stale %s from a pre-push request after changing filters",
    async (outcome) => {
      const stale = deferred<InboxPageDto>();
      vi.mocked(api.listInbox).mockReturnValueOnce(stale.promise);
      await mount();
      await act(async () => button("Notifications").click());
      vi.mocked(api.listInbox).mockResolvedValue(page([{ ...item, title: "Current filter item" }]));
      await push();
      expect(api.listInbox).toHaveBeenLastCalledWith("notifications", undefined);

      await act(async () => {
        if (outcome === "error") stale.reject(new Error("Stale request failure"));
        else stale.resolve(page([{ ...item, title: "Stale item" }]));
      });
      expect(button("Notifications").getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).toContain("Current filter item");
      expect(container.textContent).not.toContain("Stale item");
      expect(container.textContent).not.toContain("Stale request failure");
    },
  );

  it("discards pending pagination and prevents new pagination until push refresh completes", async () => {
    vi.mocked(api.listInbox).mockResolvedValueOnce(page([item], "synthetic-cursor"));
    await mount();
    const older = deferred<InboxPageDto>();
    vi.mocked(api.listInbox).mockReturnValueOnce(older.promise);
    await act(async () => button("Load older").click());
    const newest = deferred<InboxPageDto>();
    vi.mocked(api.listInbox).mockReturnValueOnce(newest.promise);
    await push();
    expect(button("Load older").disabled).toBe(true);
    await act(async () => {
      older.resolve(page([{ ...item, id: "old", title: "Stale older item" }]));
    });
    expect(button("Load older").disabled).toBe(true);
    expect(container.textContent).toContain("Refreshing…");
    expect(container.textContent).not.toContain("Stale older item");
    await act(async () => {
      newest.resolve(page([{ ...item, title: "Newest push item" }], "new-cursor"));
    });
    expect(container.textContent).toContain("Newest push item");
    expect(button("Load older").disabled).toBe(false);
  });

  it("stops push and follow-up reads after the inbox unmounts", async () => {
    await mount();
    await push();
    expect(api.listInbox).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
    await push();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(api.listInbox).toHaveBeenCalledTimes(2);
  });

  it("shows no previous account count or action while the next account loads empty", async () => {
    await mount();
    expect(api.getInboxCounts).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-testid='badge']")?.textContent).toBe("3");
    expect(findButton("Mark all read")).not.toBeUndefined();

    const staleA = deferred<{ unread: number; needsAction: number }>();
    const countsB = deferred<{ unread: number; needsAction: number }>();
    vi.mocked(api.getInboxCounts)
      .mockReturnValueOnce(staleA.promise)
      .mockReturnValueOnce(countsB.promise);
    let staleRefresh!: Promise<void>;
    act(() => {
      staleRefresh = refreshInboxCounts();
    });

    const inboxB = deferred<InboxPageDto>();
    vi.mocked(api.listInbox).mockReturnValueOnce(inboxB.promise);
    await mount("usr_b");
    expect(api.getInboxCounts).toHaveBeenCalledTimes(3);
    expect(container.querySelector("[data-testid='badge']")?.textContent).toBe("0");
    expect(findButton("Mark all read")).toBeUndefined();

    await act(async () => staleA.resolve({ unread: 9, needsAction: 1 }));
    await staleRefresh;
    expect(container.querySelector("[data-testid='badge']")?.textContent).toBe("0");
    expect(findButton("Mark all read")).toBeUndefined();

    await act(async () => {
      countsB.resolve({ unread: 0, needsAction: 0 });
      inboxB.resolve(page([]));
    });
    expect(container.textContent).toContain("Nothing yet");
    expect(container.querySelector("[data-testid='badge']")?.textContent).toBe("0");
    expect(findButton("Mark all read")).toBeUndefined();
  });
  const click = async (label: string) => act(async () => button(label).click());

  it("shows unread projects and Other alongside a read-but-open request, independent of history pagination", async () => {
    vi.mocked(api.listInbox).mockResolvedValueOnce(
      page([{ ...item, readAt: item.occurredAt }], "older"),
    );
    await mount();
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [
        {
          ...item,
          title: "Still needs a reply",
          kind: "interaction",
          needsAction: true,
          readAt: item.occurredAt,
        },
      ],
      nextCursor: "older-requests",
      unresolvedCount: 2,
    });
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project("Read", 0), project(null, 1), project("Older unread", 2)],
      totalUnread: 3,
    });
    await click("Unread");
    expect(api.listInbox).toHaveBeenLastCalledWith("needs_action", undefined);
    expect(container.textContent).toContain("Still needs a reply");
    expect(container.textContent).not.toContain("Original notification");
    expect(findButton("Read0 unread")).toBeUndefined();
    expect(button("Other1 unread").getAttribute("aria-expanded")).toBe("false");
    expect(button("Older unread2 unread")).toBeDefined();
    expect(api.listUnreadNotifications).not.toHaveBeenCalled();
    vi.mocked(api.listInbox).mockResolvedValueOnce(
      page([{ ...item, id: "older", title: "Older request", needsAction: true }]),
    );
    await click("Load older");
    expect(api.listInbox).toHaveBeenLastCalledWith("needs_action", "older-requests");
    expect(container.textContent).toContain("Older request");
    expect(api.listInboxProjects).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Inbox Zero");
  });

  it("pages through Other on demand, previews without writing and reconciles the final read", async () => {
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project(null, 2)],
      totalUnread: 2,
    });
    vi.mocked(api.listUnreadNotifications)
      .mockResolvedValueOnce({
        items: [notification],
        nextCursor: "next",
        readThroughToken: "test",
      })
      .mockResolvedValueOnce({
        items: [{ ...notification, id: "event:older", title: "Older" }],
        nextCursor: null,
        readThroughToken: "test",
      });
    await mount();
    await click("Unread");
    await click("Other2 unread");
    expect(api.listUnreadNotifications).toHaveBeenCalledWith("unfiled", null);
    await click("Load older notifications");
    expect(api.listUnreadNotifications).toHaveBeenLastCalledWith("unfiled", "next");
    expect(container.textContent).toContain("Older");
    vi.mocked(api.getInboxNotification).mockImplementation(async (id) => ({
      notification: {
        ...notification,
        id,
        title: id === notification.id ? notification.title : "Older",
        body: id === notification.id ? "Full text" : "Older full text",
        summary: null,
        status: "accepted",
      },
    }));
    await click("NoticeAgentPreview");
    expect(container.textContent).toContain("Full text");
    expect(api.markNotificationRead).not.toHaveBeenCalled();
    expect(button("Previous").disabled).toBe(true);
    await click("Next");
    expect(api.getInboxNotification).toHaveBeenLastCalledWith("event:older");
    expect(container.textContent).toContain("Older full text");
    expect(button("Next").disabled).toBe(true);
    await click("Previous");
    expect(api.getInboxNotification).toHaveBeenLastCalledWith(notification.id);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
    const pendingRead = deferred<{ ok: true }>();
    vi.mocked(api.markNotificationRead).mockReturnValueOnce(pendingRead.promise);
    await click("Mark read");
    expect(button("Next").disabled).toBe(true);
    await act(async () => pendingRead.reject(new Error("Read failed")));
    expect(container.textContent).toContain("Couldn’t mark this notification as read");
    expect(button("Next").disabled).toBe(false);
    vi.mocked(api.markNotificationRead).mockResolvedValue({ ok: true });
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project(null, 1)],
      totalUnread: 1,
    });
    vi.mocked(api.listUnreadNotifications).mockResolvedValue({
      items: [{ ...notification, id: "event:older", title: "Older" }],
      nextCursor: null,
      readThroughToken: "test",
    });
    await click("Mark read");
    expect(api.markNotificationRead).toHaveBeenCalledWith("event:notice");
    expect(api.listUnreadNotifications).toHaveBeenLastCalledWith("unfiled", null);
    expect(container.textContent).toContain("Full text");
    expect(button("Read").disabled).toBe(true);
    await click("Next");
    expect(api.getInboxNotification).toHaveBeenLastCalledWith("event:older");
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project(null, 0)],
      totalUnread: 0,
    });
    vi.mocked(api.getInboxCounts).mockResolvedValue({ unread: 0, needsAction: 0 });
    await click("Mark read");
    expect(api.markNotificationRead).toHaveBeenLastCalledWith("event:older");
    expect(container.textContent).not.toContain("Inbox Zero");
    await click("Previous");
    expect(button("Read").disabled).toBe(true);
    await click("Back to Other");
    expect(container.textContent).toContain("Inbox Zero");
    expect(container.querySelector("[data-testid='badge']")?.textContent).toBe("0");
    await click("Show all");
    expect(button("All").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Nothing yet");
  });

  it("reconciles the reader after Mark all read without changing its navigation order", async () => {
    const older = { ...notification, id: "event:older", title: "Older" };
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project(null, 2)],
      totalUnread: 2,
    });
    vi.mocked(api.listUnreadNotifications).mockResolvedValue({
      items: [notification, older],
      nextCursor: null,
      readThroughToken: "test",
    });
    let readAt: string | null = null;
    vi.mocked(api.getInboxNotification).mockImplementation(async (id) => ({
      notification: {
        ...(id === older.id ? older : notification),
        readAt,
        body: "Full text",
        summary: null,
        status: "accepted",
      },
    }));
    vi.mocked(api.markAllInboxRead).mockImplementation(async () => {
      readAt = notification.createdAt;
      return { ok: true };
    });
    await mount();
    await click("Unread");
    await click("Other2 unread");
    await click("NoticeAgentPreview");
    await click("Mark all read");
    vi.mocked(api.listInboxProjects).mockResolvedValue({ projects: [], totalUnread: 0 });
    await click("Mark all as read");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(api.markAllInboxRead).toHaveBeenCalledOnce();
    expect(button("Read").disabled).toBe(true);
    await click("Next");
    expect(api.getInboxNotification).toHaveBeenLastCalledWith(older.id);
    expect(button("Read").disabled).toBe(true);
    await click("Previous");
    expect(api.getInboxNotification).toHaveBeenLastCalledWith(notification.id);
    expect(button("Read").disabled).toBe(true);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  it("keeps a verified zero mounted through push refresh and loss of connectivity", async () => {
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    await mount();
    await click("Unread");
    const zero = container.querySelector('[role="status"]');
    expect(zero?.textContent).toContain("Inbox Zero");
    const pending = deferred<InboxPageDto>();
    vi.mocked(api.listInbox).mockReturnValueOnce(pending.promise);
    await push();
    expect(zero?.isConnected).toBe(true);
    vi.stubGlobal("navigator", { serviceWorker: worker, onLine: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
      pending.reject(new Error("Offline"));
    });
    expect(zero?.isConnected).toBe(true);
    expect(button("Show all").disabled).toBe(false);
    vi.stubGlobal("navigator", { serviceWorker: worker, onLine: true });
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project("New arrival", 1)],
      totalUnread: 1,
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(container.textContent).toContain("New arrival");
    expect(zero?.isConnected).toBe(false);
  });

  it("retries the same older page, keeps it on refresh and restores its depth after a read", async () => {
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    const summary = (count: number) => ({ projects: [project(null, count)], totalUnread: count });
    vi.mocked(api.listInboxProjects).mockImplementation(async () => summary(3));
    const newer = { items: [notification], nextCursor: "next", readThroughToken: "cut" };
    const older = {
      items: [{ ...notification, id: "event:older", title: "Older" }],
      nextCursor: null,
      readThroughToken: "cut",
    };
    vi.mocked(api.listUnreadNotifications)
      .mockResolvedValueOnce(newer)
      .mockRejectedValueOnce(new Error("Failed"))
      .mockResolvedValueOnce(older);
    await mount();
    await click("Unread");
    await click("Other3 unread");
    await click("Load older notifications");
    expect(container.textContent).toContain("Couldn’t load notifications");
    await click("Try again");
    expect(api.listUnreadNotifications).toHaveBeenLastCalledWith("unfiled", "next");
    expect(container.textContent).toContain("Older");
    await push();
    expect(api.listUnreadNotifications).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("Older");
    vi.mocked(api.listInboxProjects).mockResolvedValue(summary(2));
    vi.mocked(api.listUnreadNotifications)
      .mockResolvedValueOnce({
        ...newer,
        items: [{ ...notification, id: "event:another", title: "Another" }],
      })
      .mockResolvedValueOnce(older);
    vi.mocked(api.markNotificationRead).mockResolvedValue({ ok: true });
    await click("Mark read");
    expect(container.textContent).toContain("Another");
    expect(container.textContent).toContain("Older");
    expect(container.textContent).not.toContain("Notice");
  });

  it("distinguishes failed previews from writes and exposes the notification link", async () => {
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project(null, 1)],
      totalUnread: 1,
    });
    const linked = { ...notification, url: "https://example.test/notice" };
    vi.mocked(api.listUnreadNotifications).mockResolvedValue({
      items: [linked],
      nextCursor: null,
      readThroughToken: "cut",
    });
    vi.mocked(api.getInboxNotification)
      .mockRejectedValueOnce(new Error("Failed"))
      .mockResolvedValueOnce({
        notification: { ...linked, body: "Text", summary: null, status: "accepted" },
      });
    await mount();
    await click("Unread");
    await click("Other1 unread");
    await click("NoticeAgentPreview");
    expect(container.textContent).toContain("Couldn’t load this notification");
    await click("NoticeAgentPreview");
    expect(container.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe(linked.url);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
    vi.mocked(api.markNotificationRead).mockRejectedValueOnce(new Error("Failed"));
    await click("Mark read");
    expect(container.textContent).toContain("Couldn’t mark this notification as read");
    expect(container.textContent).toContain("Text");
  });

  it("remembers Unread per user, ignores a late summary, and persists Show all", async () => {
    const pending = deferred<InboxProjectsDto>();
    vi.mocked(api.listInboxProjects).mockReturnValueOnce(pending.promise);
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    await mount();
    await click("Unread");
    expect(container.textContent).not.toContain("Inbox Zero");
    await mount("usr_b");
    expect(button("All").getAttribute("aria-pressed")).toBe("true");
    await act(async () => pending.resolve({ projects: [project("Private", 2)], totalUnread: 2 }));
    expect(container.textContent).not.toContain("Private");
    await mount();
    expect(button("Unread").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Inbox Zero");
    await click("Show all");
    await mount("usr_b");
    await mount();
    expect(button("All").getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the summary failure during pending pagination until a successful refresh", async () => {
    await mount();
    vi.mocked(api.listInboxProjects).mockRejectedValueOnce(new Error("Projects unavailable"));
    vi.mocked(api.listInbox)
      .mockResolvedValueOnce({
        items: [{ ...item, needsAction: true }],
        nextCursor: "older",
        unresolvedCount: 2,
      })
      .mockResolvedValueOnce({
        items: [{ ...item, id: "other", title: "Second request", needsAction: true }],
        nextCursor: null,
        unresolvedCount: 2,
      });
    await click("Unread");
    await click("Load older");
    expect(container.textContent).toContain("Second request");
    expect(container.textContent).toContain("Projects unavailable");
    vi.mocked(api.listInboxProjects).mockResolvedValue({
      projects: [project("Recovered", 1)],
      totalUnread: 1,
    });
    await click("Refresh");
    expect(container.textContent).not.toContain("Projects unavailable");
    expect(container.textContent).toContain("Recovered");
  });

  it("keeps pending items if summaries fail and never reports zero after a failed request", async () => {
    await mount();
    vi.mocked(api.listInboxProjects).mockRejectedValueOnce(new Error("Projects unavailable"));
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [{ ...item, readAt: item.occurredAt, needsAction: true }],
      nextCursor: null,
      unresolvedCount: 1,
    });
    await click("Unread");
    expect(container.textContent).toContain("Projects unavailable");
    expect(container.textContent).toContain("Original notification");
    expect(container.textContent).not.toContain("Inbox Zero");
    await push();
    expect(container.textContent).not.toContain("Inbox Zero");
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    await push();
    expect(container.textContent).toContain("Inbox Zero");
    vi.mocked(api.listInbox).mockRejectedValueOnce(new Error("Requests unavailable"));
    await click("Refresh");
    expect(container.textContent).toContain("Requests unavailable");
    expect(container.textContent).not.toContain("Inbox Zero");
  });

  it("falls back to All and permits switching when storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    });
    vi.mocked(api.listInbox).mockResolvedValue(page([]));
    await mount();
    expect(button("All").getAttribute("aria-pressed")).toBe("true");
    await click("Unread");
    expect(container.textContent).toContain("Inbox Zero");
    await click("Show all");
    expect(container.textContent).toContain("Nothing yet");
  });
});
