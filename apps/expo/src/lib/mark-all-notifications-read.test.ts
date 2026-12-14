import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMarkAllNotificationsRead } from "./mark-all-notifications-read";
import {
  enqueueNotificationReadWrite,
  resetNotificationReadQueue,
} from "./notification-read-queue";

const state = vi.hoisted(() => ({
  user: "A",
  generation: 1,
  list: vi.fn(async () => ({ items: [{}] as object[], readThroughToken: "snapshot" })),
  mark: vi.fn(async () => ({ ok: true, updated: 3 })),
  invalidate: vi.fn(),
  failure: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("react-native", () => ({ Alert: { alert: state.alert } }));
vi.mock("./api", () => ({
  api: { listInboxNotifications: state.list, markAllNotificationsRead: state.mark },
}));
vi.mock("./app-directory", () => ({
  getActiveUserId: () => state.user,
  invalidateCountsAfterBulkRead: state.invalidate,
}));
vi.mock("./inbox-cache", () => ({ getInboxCacheGeneration: () => state.generation }));
vi.mock("./haptics", () => ({ alertFailure: state.failure }));

function setup(isFocused = () => true) {
  const refresh = vi.fn(async () => {});
  const setBusy = vi.fn();
  const run = createMarkAllNotificationsRead({
    userId: "A",
    generation: 1,
    mounted: () => true,
    isFocused,
    setBusy,
    refresh,
  });
  const dialog = Promise.withResolvers<{ cancel: () => void; confirm: () => void }>();
  state.alert.mockImplementationOnce((_title, _body, buttons) => {
    dialog.resolve({ cancel: buttons[0].onPress, confirm: buttons[1].onPress });
  });
  return { run, refresh, setBusy, dialog: dialog.promise };
}

describe("Inbox Mark All as Read", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetNotificationReadQueue();
    state.generation = 1;
    state.user = "A";
  });

  it("waits for earlier read tails, takes one snapshot, then confirms once and refreshes", async () => {
    const { run, dialog, refresh, setBusy } = setup();
    const first = Promise.withResolvers<string>();
    void enqueueNotificationReadWrite("event:1", { write: () => first.promise });
    const last = Promise.withResolvers<null>();
    const tail = enqueueNotificationReadWrite("event:1", { write: () => last.promise });
    const task = run();
    first.resolve("read");
    await run();
    expect(state.list).not.toHaveBeenCalled();
    last.resolve(null);
    await tail;
    const { confirm } = await dialog;
    expect(state.list.mock.calls).toEqual([[{ unread: true, limit: 1 }]]);
    expect(state.alert.mock.calls[0]?.[1]).toMatch(/all projects and Other.*Pending requests/);
    expect(state.mark).not.toHaveBeenCalled();
    await run();
    confirm();
    await task;
    expect(state.mark.mock.calls).toEqual([[{ readThrough: "snapshot" }]]);
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(setBusy.mock.calls).toEqual([[true], [false]]);
  });

  it("cancels without writing or touching counts", async () => {
    const { run, dialog, refresh, setBusy } = setup();
    const task = run();
    (await dialog).cancel();
    await task;
    expect(state.mark).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(setBusy).toHaveBeenLastCalledWith(false);
  });

  it("reconciles an already empty snapshot without prompting or posting", async () => {
    const { run, refresh } = setup();
    state.list.mockResolvedValueOnce({ items: [], readThroughToken: "empty" });
    await run();
    expect(state.alert).not.toHaveBeenCalled();
    expect(state.mark).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each(["offline", "missing token", "write"])(
    "keeps counts on %s failure and retries from scratch",
    async (stage) => {
      const { run, dialog, refresh } = setup();
      if (stage === "offline") state.list.mockRejectedValueOnce(new Error("offline"));
      if (stage === "missing token")
        state.list.mockResolvedValueOnce({ items: [{}], readThroughToken: "" });
      if (stage === "write") state.mark.mockRejectedValueOnce(new Error("failed"));
      const task = run();
      if (stage === "write") (await dialog).confirm();
      await task;
      expect(state.failure).toHaveBeenCalledOnce();
      expect(state.mark).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
      expect(state.invalidate).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      state.list.mockResolvedValueOnce({ items: [{}], readThroughToken: "fresh" });
      state.alert.mockReset().mockImplementation((_title, _body, buttons) => buttons[1].onPress());
      await run();
      expect(state.mark).toHaveBeenLastCalledWith({ readThrough: "fresh" });
      expect(refresh).toHaveBeenCalledOnce();
    },
  );

  it.each(["account", "generation"])("drops confirmation from an earlier %s", async (change) => {
    const { run, dialog, refresh } = setup();
    const task = run();
    const { confirm } = await dialog;
    if (change === "account") state.user = "B";
    else state.generation++;
    confirm();
    await task;
    expect(state.mark).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not present a delayed confirmation on another screen", async () => {
    let focused = true;
    const { run, setBusy } = setup(() => focused);
    state.list.mockImplementationOnce(async () => {
      focused = false;
      return { items: [{}], readThroughToken: "snapshot" };
    });
    state.alert.mockReset().mockImplementation((_title, _body, buttons) => buttons[0].onPress());
    await run();
    expect(state.alert).not.toHaveBeenCalled();
    expect(state.mark).not.toHaveBeenCalled();
    expect(setBusy).toHaveBeenLastCalledWith(false);
  });

  it("discards the snapshot before showing a prompt if the account changes during the read", async () => {
    const { run } = setup();
    state.list.mockImplementationOnce(async () => {
      state.generation++;
      return { items: [{}], readThroughToken: "old" };
    });
    await run();
    expect(state.alert).not.toHaveBeenCalled();
    expect(state.mark).not.toHaveBeenCalled();
  });

  it("distinguishes a failed refresh from a failed write and never replays it", async () => {
    const { run, refresh, dialog } = setup();
    const error = new Error("offline");
    refresh.mockRejectedValueOnce(error);
    const task = run();
    (await dialog).confirm();
    await task;
    expect(state.mark).toHaveBeenCalledOnce();
    expect(state.failure).toHaveBeenCalledWith("Couldn’t Refresh Inbox", error);
  });

  it("ignores a write settling after sign-out", async () => {
    const { run, dialog, refresh, setBusy } = setup();
    state.mark.mockImplementationOnce(async () => {
      state.generation++;
      return { ok: true, updated: 5 };
    });
    const task = run();
    (await dialog).confirm();
    await task;
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(state.failure).not.toHaveBeenCalled();
    expect(setBusy.mock.calls).toEqual([[true]]);
  });
});
