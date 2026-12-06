import { describe, expect, it, vi } from "vitest";
import { createPendingInviteReplayer } from "./pending-invite-replay";

describe("pending-invite replay (item 7)", () => {
  it("runs at most one in-flight replay per ready generation and deduplicates repeat checks", async () => {
    let generation = 1;
    let signedInReady = true;
    let resolveRead!: (value: string | null) => void;
    const readPendingCode = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const deletePendingCode = vi.fn(async () => {});
    const openJoin = vi.fn();

    const replayer = createPendingInviteReplayer({
      getGeneration: () => generation,
      isSignedInReady: () => signedInReady,
      readPendingCode,
      deletePendingCode,
      openJoin,
    });

    // Two concurrent triggers in the same generation -> only ONE SecureStore read.
    const first = replayer.replayIfReady();
    const second = replayer.replayIfReady();
    expect(readPendingCode).toHaveBeenCalledTimes(1);

    resolveRead("INVITE123");
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("INVITE123");

    // Re-triggering within the same generation (e.g. pathname change) does NOT re-read.
    await expect(replayer.replayIfReady()).resolves.toBe(false);
    expect(readPendingCode).toHaveBeenCalledTimes(1);

    // Passing shouldProceed checks the captured generation and readiness dynamically.
    const shouldProceed = openJoin.mock.calls[0]?.[1]?.shouldProceed as () => boolean;
    expect(shouldProceed()).toBe(true);
    signedInReady = false;
    expect(shouldProceed()).toBe(false);
    signedInReady = true;
    generation = 2;
    expect(shouldProceed()).toBe(false);
  });

  it("preserves PENDING_JOIN_CODE_KEY and skips goTo if the account switches during the SecureStore read", async () => {
    let generation = 1;
    let resolveReadA!: (value: string | null) => void;
    const readPendingCode = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveReadA = resolve;
          }),
      )
      .mockResolvedValueOnce("JOIN_KEEP_ME");
    const deletePendingCode = vi.fn(async () => {});
    const openJoin = vi.fn();

    const replayer = createPendingInviteReplayer({
      getGeneration: () => generation,
      isSignedInReady: () => true,
      readPendingCode,
      deletePendingCode,
      openJoin,
    });

    // Account A starts reading SecureStore.
    const replayA = replayer.replayIfReady();

    // Account switches to B BEFORE Account A's SecureStore read settles.
    generation = 2;

    // Account A's read resolves -> MUST NOT delete PENDING_JOIN_CODE_KEY or navigate!
    resolveReadA("JOIN_KEEP_ME");
    await expect(replayA).resolves.toBe(false);
    expect(deletePendingCode).not.toHaveBeenCalled();
    expect(openJoin).not.toHaveBeenCalled();

    // Account B can now replay and consume the preserved invite code cleanly.
    await expect(replayer.replayIfReady()).resolves.toBe(true);
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("JOIN_KEEP_ME");
  });

  it("drops deferred navigation when account switches during deletePendingCode", async () => {
    let generation = 4;
    let resolveDelete!: () => void;
    const deletePendingCode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const openJoin = vi.fn();

    const replayer = createPendingInviteReplayer({
      getGeneration: () => generation,
      isSignedInReady: () => true,
      readPendingCode: async () => "JOIN_LATE",
      deletePendingCode,
      openJoin,
    });

    const replay = replayer.replayIfReady();
    // Wait a microtask so readPendingCode finishes and deletePendingCode starts.
    await Promise.resolve();
    generation = 5;
    resolveDelete();

    await expect(replay).resolves.toBe(false);
    expect(openJoin).not.toHaveBeenCalled();
  });
});
