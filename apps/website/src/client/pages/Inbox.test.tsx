// @vitest-environment happy-dom
import type { InboxDetailDto, InboxItemDto } from "@hark/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { resetNavCounts, useNavCounts } from "../lib/counts";
import { Inbox } from "./Inbox";

const session = { user: { id: "usr_synthetic", email: "operator@example.test", image: null } };

vi.mock("../lib/auth", () => ({
  useSession: () => ({ data: session, isPending: false }),
  signOut: vi.fn(async () => {}),
  signInWithApple: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  // `InboxDetailView` only uses this for an `instanceof` check on a failure.
  ApiRequestError: Error,
  api: {
    listInbox: vi.fn(),
    listInboxProjects: vi.fn(),
    getInboxItem: vi.fn(),
    getInboxCounts: vi.fn(),
    markInboxItemRead: vi.fn(),
    markAllInboxRead: vi.fn(),
    listLiveActivities: vi.fn(),
    listEvents: vi.fn(),
    getBoard: vi.fn(async () => ({ waiting: [] })),
  },
}));

/** Stands in for the navigation badge, which reads the same shared counts. */
function Badge() {
  return <p data-testid="badge">{useNavCounts(session.user.id).inboxUnread}</p>;
}

const item: InboxItemDto = {
  id: "ibox:interaction:int_1",
  kind: "interaction",
  sourceName: "Deploy Agent",
  sourceImageUrl: null,
  title: "Production approval",
  body: "Approve the reviewed release after the checks pass.",
  imageUrl: null,
  url: null,
  status: "pending",
  result: null,
  accepted: 1,
  failed: 0,
  needsAction: true,
  readAt: null,
  occurredAt: "2026-07-30T19:00:00.000Z",
  updatedAt: "2026-07-30T19:00:00.000Z",
  action: {
    interactionId: "int_1",
    kind: "approval",
    choices: ["approve", "deny"],
    actionDigest: "a".repeat(64),
    primaryLabel: "Approve",
    secondaryLabel: "Deny",
    expiresAt: "2026-07-30T20:00:00.000Z",
  },
};

const detail: InboxDetailDto = {
  item,
  events: [
    {
      id: "event_1",
      kind: "created",
      detail: "Accepted by one device.",
      result: "Pending",
      accepted: 1,
      failed: 0,
      occurredAt: item.occurredAt,
    },
  ],
};

describe("inbox pages", () => {
  let container: HTMLDivElement;
  let root: Root;
  /** What the server would answer right now, as actions change it. */
  let unread = 3;

  const mount = async (path: string, state?: unknown) => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[{ pathname: path, state }]}>
          <Routes>
            <Route element={<Inbox />} path="/inbox" />
            <Route element={<Inbox />} path="/inbox/:id" />
          </Routes>
          <Badge />
        </MemoryRouter>,
      ),
    );
  };
  const badge = () => container.querySelector("[data-testid='badge']")?.textContent;
  const click = async (element: Element | null | undefined) => {
    if (!element) throw new Error("Nothing to click");
    await act(async () => (element as HTMLElement).click());
  };
  const row = () => {
    const link = container.querySelector(`a[href='/inbox/${encodeURIComponent(item.id)}']`);
    return link?.closest("[hidden]") ? null : link;
  };
  const back = () =>
    [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Inbox");

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetNavCounts();
    vi.mocked(api.listInbox)
      .mockReset()
      .mockResolvedValue({ items: [item], nextCursor: null, unresolvedCount: 1 });
    vi.mocked(api.getInboxItem).mockReset().mockResolvedValue(detail);
    vi.mocked(api.markInboxItemRead).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(api.markAllInboxRead).mockReset().mockResolvedValue({ ok: true });
    unread = 3;
    vi.mocked(api.getInboxCounts)
      .mockReset()
      .mockImplementation(async () => ({ unread, needsAction: 1 }));
    vi.mocked(api.listLiveActivities).mockReset().mockResolvedValue({ activities: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lists items with the filters and the Activity view", async () => {
    await mount("/inbox");
    expect(container.textContent).toContain("Production approval");
    for (const label of ["All", "Needs action", "Active", "Failed", "Notifications", "Activity"]) {
      expect([...container.querySelectorAll("button")].map((node) => node.textContent)).toContain(
        label,
      );
    }
  });

  it("swaps the list for the delivery log on the Activity filter", async () => {
    vi.mocked(api.listEvents).mockResolvedValue({ events: [] });
    await mount("/inbox");
    await click(
      [...container.querySelectorAll("button")].find((node) => node.textContent === "Activity"),
    );
    expect(api.listEvents).toHaveBeenCalled();
    expect(container.textContent).toContain("Latest webhook delivery attempts");
    expect(container.textContent).not.toContain("Production approval");
  });

  it("opens an item as its own page and marks it read", async () => {
    await mount("/inbox");
    await click(row());

    expect(api.getInboxItem).toHaveBeenCalledWith(item.id);
    expect(api.markInboxItemRead).toHaveBeenCalledWith(item.id);
    expect(container.textContent).toContain("Timeline");
    expect(container.textContent).toContain("Accepted by one device.");
    expect(container.textContent).toContain("Needs your response");
    // The detail replaces the list rather than floating over it.
    expect(row()).toBeNull();
  });

  it("steps through the opening filter across read receipts and returns in one Back", async () => {
    const older = {
      ...item,
      id: "ibox:event:older",
      kind: "notification" as const,
      title: "Older notification",
      action: null,
    };
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [item, older],
      nextCursor: null,
      unresolvedCount: 1,
    });
    vi.mocked(api.getInboxItem).mockImplementation(async (id) => ({
      ...detail,
      item: id === older.id ? older : item,
    }));
    const previous = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Previous notification"]');
    const next = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Next notification"]');
    await mount("/inbox");
    await click(button("Failed"));
    await click(row());
    expect(previous()?.disabled).toBe(true);

    vi.mocked(api.listInbox).mockResolvedValue({
      items: [older],
      nextCursor: null,
      unresolvedCount: 0,
    });
    await click(next());
    const heading = [...container.querySelectorAll("h1")].find((node) => !node.closest("[hidden]"));
    expect(heading?.textContent).toBe(older.title);
    expect(api.markInboxItemRead).toHaveBeenCalledWith(older.id);
    expect(next()?.disabled).toBe(true);
    const swipeRight = async (startX: number) => {
      const touch = { bubbles: true, pointerType: "touch", pointerId: 1, isPrimary: true };
      await act(async () => {
        heading?.dispatchEvent(new PointerEvent("pointerdown", { ...touch, clientX: startX }));
        heading?.dispatchEvent(new PointerEvent("pointerup", { ...touch, clientX: startX + 90 }));
      });
    };
    await swipeRight(12);
    expect(api.getInboxItem).toHaveBeenLastCalledWith(older.id);
    await swipeRight(150);
    expect(api.getInboxItem).toHaveBeenLastCalledWith(item.id);
    await click(next());
    await click(back());
    expect(button("Failed")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[aria-label="Notification navigation"]')).toBeNull();
  });

  it("goes back to the list it came from", async () => {
    await mount("/inbox");
    await click(row());
    await click(back());

    expect(container.textContent).toContain("Production approval");
    expect(row()).not.toBeNull();
  });

  it("opens a deep-linked item, and its back link lands on the inbox", async () => {
    await mount(`/inbox/${encodeURIComponent(item.id)}`);
    expect(api.getInboxItem).toHaveBeenCalledWith(item.id);
    expect(container.textContent).toContain("Production approval");

    // Nothing to pop: a push deep link is the first entry in the history.
    await click(back());
    expect(row()).not.toBeNull();
  });

  it("does not mount a background Inbox on a detail reload with saved navigation", async () => {
    await mount(`/inbox/${encodeURIComponent(item.id)}`, {
      navigationIds: [item.id, "ibox:older"],
    });
    expect(api.listInbox).not.toHaveBeenCalled();
    expect(api.listLiveActivities).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Next notification"]')).not.toBeNull();
    await click(back());
    expect(api.listInbox).toHaveBeenCalledOnce();
  });

  it("ignores a malformed saved navigation snapshot", async () => {
    await mount(`/inbox/${encodeURIComponent(item.id)}`, { navigationIds: { id: item.id } });
    expect(container.textContent).toContain("Production approval");
    expect(container.querySelector('[aria-label="Notification navigation"]')).toBeNull();
  });

  it("names the problem when an item cannot be loaded", async () => {
    vi.mocked(api.getInboxItem).mockRejectedValue(new Error("Item not found"));
    await mount(`/inbox/${encodeURIComponent(item.id)}`);
    expect(container.textContent).toContain("This notification is not available");
    expect(container.textContent).toContain("Item not found");
  });

  /**
   * The badge is the exact unread total from the server, so every action that
   * changes read state asks for it again rather than adjusting a local guess.
   */
  it("drops the badge when opening an unread item reads it", async () => {
    await mount("/inbox");
    expect(badge()).toBe("3");

    unread = 2;
    await click(row());

    expect(api.markInboxItemRead).toHaveBeenCalledWith(item.id);
    expect(badge()).toBe("2");
  });

  it("leaves the badge alone for an item that was already read", async () => {
    vi.mocked(api.getInboxItem).mockResolvedValue({
      ...detail,
      item: { ...item, readAt: "2026-07-30T19:30:00.000Z" },
    });
    await mount("/inbox");
    unread = 2;
    await click(row());

    expect(api.markInboxItemRead).not.toHaveBeenCalled();
    expect(badge()).toBe("3");
  });

  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent === label);
  const answer = async (label: string) => {
    await click(button(label));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
  };

  it("refreshes off-page unread counts when returning from a read detail", async () => {
    const read = { ...item, readAt: item.occurredAt };
    vi.mocked(api.getInboxItem).mockResolvedValue({ ...detail, item: read });
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [read],
      nextCursor: "older",
      unresolvedCount: 1,
    });
    unread = 0;
    await mount(`/inbox/${encodeURIComponent(item.id)}`);
    expect(badge()).toBe("0");
    unread = 1;
    await click(back());
    expect(badge()).toBe("1");
    expect(button("Mark all read")?.disabled).toBe(false);
  });

  it("confirms the whole Inbox even when unread items are beyond the page or filter", async () => {
    vi.useFakeTimers();
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [{ ...item, readAt: item.occurredAt }],
      nextCursor: "older",
      unresolvedCount: 1,
    });
    await mount("/inbox");
    expect(button("Mark all read")?.disabled).toBe(false);
    vi.mocked(api.listInbox).mockResolvedValue({ items: [], nextCursor: null, unresolvedCount: 1 });
    await click(button("Failed"));
    await click(button("Mark all read"));
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("entire Inbox");
    expect(container.textContent).toContain("Pending requests will stay open");
    expect(api.markAllInboxRead).not.toHaveBeenCalled();
    await answer("Cancel");
    expect(api.markAllInboxRead).not.toHaveBeenCalled();
    expect(badge()).toBe("3");
    await click(button("Mark all read"));
    unread = 0;
    await answer("Mark all as read");
    expect(api.markAllInboxRead).toHaveBeenCalledOnce();
    expect(api.listInbox).toHaveBeenLastCalledWith("failed", undefined);
    expect(badge()).toBe("0");
    expect(button("Mark all read")).toBeUndefined();
    expect(container.textContent).toContain("1 waiting");
  });

  it("keeps a read request in Unread after mark-all and restores the filter on return", async () => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k),
      setItem: (k: string, v: string) => store.set(k, v),
    });
    vi.mocked(api.listInboxProjects).mockResolvedValue({ projects: [], totalUnread: 0 });
    await mount("/inbox");
    await click(button("Unread"));
    await click(button("Mark all read"));
    unread = 0;
    const read = { ...item, readAt: item.occurredAt };
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [read],
      nextCursor: null,
      unresolvedCount: 1,
    });
    await answer("Mark all as read");
    expect(api.markAllInboxRead).toHaveBeenCalledOnce();
    expect(api.listInbox).toHaveBeenLastCalledWith("needs_action", undefined);
    expect(container.textContent).toContain("Production approval");
    expect(container.textContent).not.toContain("Inbox Zero");
    vi.mocked(api.getInboxItem).mockResolvedValue({ ...detail, item: read });
    await click(row());
    vi.mocked(api.listInbox).mockResolvedValue({ items: [], nextCursor: null, unresolvedCount: 0 });
    await click(back());
    expect(button("Unread")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Inbox Zero");
  });

  it("keeps the badge on failure and refreshes to the actual count on retry", async () => {
    vi.useFakeTimers();
    vi.mocked(api.markAllInboxRead).mockRejectedValueOnce(new Error("Read failed"));
    await mount("/inbox");
    await click(button("Mark all read"));
    await answer("Mark all as read");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Read failed");
    expect(badge()).toBe("3");
    await click(button("Mark all read"));
    unread = 1;
    await answer("Mark all as read");
    expect(badge()).toBe("1");
    expect(button("Mark all read")?.disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("refreshes the shared badge after navigating away during mark all", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    vi.mocked(api.markAllInboxRead).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true });
        }),
    );
    vi.mocked(api.getInboxItem).mockResolvedValue({
      ...detail,
      item: { ...item, readAt: item.occurredAt },
    });
    await mount("/inbox");
    await click(button("Mark all read"));
    await answer("Mark all as read");
    await click(row());
    expect(api.getInboxItem).toHaveBeenCalledOnce();
    expect(badge()).toBe("3");
    unread = 0;
    await act(async () => finish());
    expect(badge()).toBe("0");
    expect(api.listInbox).toHaveBeenCalledOnce();
  });

  it("does not submit a confirmation after losing connectivity", async () => {
    vi.useFakeTimers();
    await mount("/inbox");
    await click(button("Mark all read"));
    vi.stubGlobal("navigator", { onLine: false });
    await answer("Mark all as read");
    expect(api.markAllInboxRead).not.toHaveBeenCalled();
    expect(badge()).toBe("3");
  });

  it("drops an old confirmation if the account changes while the dialog closes", async () => {
    vi.useFakeTimers();
    await mount("/inbox");
    await click(button("Mark all read"));
    await click(button("Mark all as read"));
    const previousId = session.user.id;
    try {
      session.user.id = "second_account";
      await mount("/inbox");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(api.markAllInboxRead).not.toHaveBeenCalled();
    } finally {
      session.user.id = previousId;
    }
  });
});
