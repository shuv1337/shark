import { beforeEach, describe, expect, it, vi } from "vitest";
import { inboxProjection, readUnreadOnly, saveUnreadOnly } from "./inbox-filter";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-secure-store", () => ({
  getItem: (key: string) => store.get(key),
  setItem: (key: string, value: string) => {
    if (!/^[a-zA-Z0-9._-]+$/.test(key)) throw new Error("Invalid SecureStore key");
    store.set(key, value);
  },
}));

function project(projectId: string | null, unreadCount: number) {
  return {
    projectId,
    name: projectId ?? "Other",
    unreadCount,
    totalCount: 4,
    latestTitle: "Already read",
    latestPreview: null,
    latestAt: null,
  };
}

const caughtUp = { pending: 0, waiting: false, failed: false };

describe("Inbox Unread filter", () => {
  beforeEach(() => {
    store.clear();
  });

  it("keeps older unread notifications and Other without changing the full summary", () => {
    const projects = [project("first", 0), project(null, 1), project("last", 2)];
    const filtered = inboxProjection(projects, true, caughtUp);
    expect(filtered.visible.map((p) => p.name)).toEqual(["Other", "last"]);
    expect(filtered.inboxZero).toBe(false);
    expect(inboxProjection(projects, false, caughtUp).visible.map((p) => p.name)).toEqual([
      "first",
      "Other",
      "last",
    ]);
  });

  it("requires both an empty unread list and no outstanding requests", () => {
    const read = [project("first", 0), project(null, 0)];
    expect(inboxProjection(read, true, { ...caughtUp, waiting: true }).inboxZero).toBe(false);
    expect(inboxProjection(read, true, caughtUp).inboxZero).toBe(true);
    expect(inboxProjection([], true, caughtUp).inboxZero).toBe(true);
    expect(inboxProjection([], false, caughtUp).inboxZero).toBe(false);
  });

  it("waits for server confirmation after the last answer and offers retry on failure", () => {
    const answered = { pending: 1, waiting: false, failed: false };
    expect(inboxProjection([], true, answered).inboxZero).toBe(false);
    expect(inboxProjection([], true, { ...answered, failed: true })).toMatchObject({
      inboxZero: false,
      retry: true,
    });
    expect(inboxProjection([], true, caughtUp)).toMatchObject({ inboxZero: true, retry: false });
  });

  it("restores only the current account and remembers Show All", () => {
    saveUnreadOnly("a/b", true);
    expect(readUnreadOnly("a/b")).toBe(true);
    expect(readUnreadOnly("a_47_b")).toBe(false);
    expect(readUnreadOnly(null)).toBe(false);
    saveUnreadOnly("a/b", false);
    expect(readUnreadOnly("a/b")).toBe(false);
  });

  it("defaults to All when storage is invalid or unavailable", () => {
    store.set("hark.inbox.unread.u", "unknown");
    expect(readUnreadOnly("u")).toBe(false);
    const fail = () => {
      throw new Error("unavailable");
    };
    vi.spyOn(store, "get").mockImplementationOnce(fail);
    vi.spyOn(store, "set").mockImplementationOnce(fail);
    expect(readUnreadOnly("u")).toBe(false);
    expect(() => saveUnreadOnly("u", true)).not.toThrow();
    vi.restoreAllMocks();
  });
});
