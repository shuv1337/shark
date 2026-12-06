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

  it("preserves PENDING_JOIN_CODE_KEY on sign-out during A's read and automatically replays B when A->B switches during A's read", async () => {
    let generation = 1;
    let signedInReady = true;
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
      isSignedInReady: () => signedInReady,
      readPendingCode,
      deletePendingCode,
      openJoin,
    });

    // Account A starts reading SecureStore.
    const replayA = replayer.replayIfReady();

    // Account A signs out before its read settles -> must preserve code and skip goTo.
    signedInReady = false;
    generation = 2;
    resolveReadA("JOIN_KEEP_ME");
    await expect(replayA).resolves.toBe(false);
    expect(deletePendingCode).not.toHaveBeenCalled();
    expect(openJoin).not.toHaveBeenCalled();

    // Account B later becomes ready and consumes the preserved code cleanly.
    signedInReady = true;
    await expect(replayer.replayIfReady()).resolves.toBe(true);
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("JOIN_KEEP_ME");
  });

  it("re-triggers replay in finally when A->B switches while A's read is in flight and B is already ready", async () => {
    let generation = 1;
    let resolveReadA!: (value: string | null) => void;
    let resolveReadB!: (value: string | null) => void;
    const readPendingCode = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveReadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveReadB = resolve;
          }),
      );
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
    expect(readPendingCode).toHaveBeenCalledTimes(1);

    // Direct A -> B switch while A's read is still in flight; B's effect fires
    // while inFlight === true, so it cannot overlap SecureStore access.
    generation = 2;
    await expect(replayer.replayIfReady()).resolves.toBe(false);
    expect(readPendingCode).toHaveBeenCalledTimes(1);

    // A's read settles -> A does NOT delete or navigate, and `finally` automatically kicks off B's replay!
    resolveReadA("JOIN_FOR_B");
    await expect(replayA).resolves.toBe(false);
    expect(readPendingCode).toHaveBeenCalledTimes(2);
    expect(deletePendingCode).not.toHaveBeenCalled();
    expect(openJoin).not.toHaveBeenCalled();

    // B's replay resolves -> consumes code and opens Join for B.
    resolveReadB("JOIN_FOR_B");
    await vi.waitFor(() => {
      expect(openJoin).toHaveBeenCalledTimes(1);
    });
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("JOIN_FOR_B");
  });

  it("drops deferred navigation when account switches during deletePendingCode", async () => {
    let generation = 4;
    let resolveDelete!: () => void;
    const readPendingCode = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("JOIN_LATE")
      .mockResolvedValueOnce(null);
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
      readPendingCode,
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

  it("does not open Join on delete failure, keeps code, and retries on next ready/app-active (item 7)", async () => {
    const readPendingCode = vi.fn(async () => "JOIN_RETRY_DEL");
    const deletePendingCode = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Keychain locked"))
      .mockResolvedValueOnce(undefined);
    const openJoin = vi.fn();

    const replayer = createPendingInviteReplayer({
      getGeneration: () => 1,
      isSignedInReady: () => true,
      readPendingCode,
      deletePendingCode,
      openJoin,
    });

    // Attempt 1: delete fails -> MUST NOT open Join.
    await expect(replayer.replayIfReady()).resolves.toBe(false);
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin).not.toHaveBeenCalled();

    // Attempt 2 (e.g. next app-active): delete succeeds -> opens Join once.
    await expect(replayer.replayIfReady()).resolves.toBe(true);
    expect(deletePendingCode).toHaveBeenCalledTimes(2);
    expect(openJoin).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("JOIN_RETRY_DEL");

    // Attempt 3: already consumed for this generation -> no-op.
    await expect(replayer.replayIfReady()).resolves.toBe(false);
    expect(readPendingCode).toHaveBeenCalledTimes(2);
  });

  it("retries SecureStore read failures up to the bounded maxAttempts cap (item 7)", async () => {
    const readPendingCode = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("Storage busy"))
      .mockResolvedValueOnce("JOIN_AFTER_READ_RETRY");
    const deletePendingCode = vi.fn(async () => {});
    const openJoin = vi.fn();

    const replayer = createPendingInviteReplayer({
      getGeneration: () => 1,
      isSignedInReady: () => true,
      readPendingCode,
      deletePendingCode,
      openJoin,
      maxAttempts: 2,
    });

    // Attempt 1 fails on read -> retryable.
    await expect(replayer.replayIfReady()).resolves.toBe(false);
    expect(openJoin).not.toHaveBeenCalled();

    // Attempt 2 succeeds -> deletes and opens Join.
    await expect(replayer.replayIfReady()).resolves.toBe(true);
    expect(deletePendingCode).toHaveBeenCalledTimes(1);
    expect(openJoin).toHaveBeenCalledTimes(1);
    expect(openJoin.mock.calls[0]?.[0]).toBe("JOIN_AFTER_READ_RETRY");

    // Bounded cap stops infinite retries on persistent failures within one generation.
    let generation = 2;
    const alwaysFail = vi.fn<() => Promise<string | null>>(async () => {
      throw new Error("Persistent keychain error");
    });
    const bounded = createPendingInviteReplayer({
      getGeneration: () => generation,
      isSignedInReady: () => true,
      readPendingCode: alwaysFail,
      deletePendingCode: vi.fn(async () => {}),
      openJoin: vi.fn(),
      maxAttempts: 2,
    });
    await expect(bounded.replayIfReady()).resolves.toBe(false);
    await expect(bounded.replayIfReady()).resolves.toBe(false);
    await expect(bounded.replayIfReady()).resolves.toBe(false);
    expect(alwaysFail).toHaveBeenCalledTimes(2);

    // New generation resets the bounded counter.
    generation = 3;
    await expect(bounded.replayIfReady()).resolves.toBe(false);
    expect(alwaysFail).toHaveBeenCalledTimes(3);
  });
});
