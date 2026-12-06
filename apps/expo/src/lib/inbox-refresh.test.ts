import { describe, expect, it, vi } from "vitest";
import {
  createFocusRefreshPolicy,
  createRefreshSequence,
  runGenerationAwareRefresh,
} from "./inbox-refresh";

describe("createFocusRefreshPolicy", () => {
  it("skips the mount focus so the initial-load effect owns it", () => {
    const policy = createFocusRefreshPolicy();
    expect(policy.onFocus(true)).toBe(false);
  });

  it("refreshes when focus returns after a blur", () => {
    const policy = createFocusRefreshPolicy();
    policy.onFocus(true); // Mount.
    policy.onBlur(); // Project screen pushed.
    expect(policy.onFocus(true)).toBe(true); // Back to the inbox.
  });

  it("requires a new blur before the next focus refresh", () => {
    const policy = createFocusRefreshPolicy();
    policy.onFocus(true);
    policy.onBlur();
    expect(policy.onFocus(true)).toBe(true);
    // A repeated focus without an intervening blur (effect re-run) is inert.
    expect(policy.onFocus(true)).toBe(false);
    policy.onBlur();
    expect(policy.onFocus(true)).toBe(true);
  });

  it("defers to the initial load while the session or device is not ready", () => {
    const policy = createFocusRefreshPolicy();
    policy.onFocus(false);
    policy.onBlur();
    expect(policy.onFocus(false)).toBe(false);
    // The initial-load effect fires when its gates open; the next real
    // return to the screen refreshes again.
    policy.onBlur();
    expect(policy.onFocus(true)).toBe(true);
  });
});

describe("createRefreshSequence", () => {
  it("treats only the newest begun refresh as current", () => {
    const sequence = createRefreshSequence();
    const first = sequence.begin();
    expect(sequence.isCurrent(first)).toBe(true);

    // A focus refresh starts while the timer refresh is still in flight:
    // the older response must not apply.
    const second = sequence.begin();
    expect(sequence.isCurrent(first)).toBe(false);
    expect(sequence.isCurrent(second)).toBe(true);
  });

  it("never treats a foreign or stale token as current", () => {
    const sequence = createRefreshSequence();
    expect(sequence.isCurrent(0)).toBe(false);
    expect(sequence.isCurrent(1)).toBe(false);
    sequence.begin();
    expect(sequence.isCurrent(2)).toBe(false);
  });
});

describe("runGenerationAwareRefresh", () => {
  it("populates on first cold-launch load when user scope is set synchronously before mounting", async () => {
    // Simulates RootLayout setting user scope synchronously before Inbox mounts:
    // generation is already 1 when Inbox's initial refresh starts, and stays 1.
    const generation = 1;
    const sequence = createRefreshSequence();
    let summary: string | null = null;
    const fetchSpy = vi.fn(async () => "user-a-inbox");

    const outcome = await runGenerationAwareRefresh({
      sequence,
      getGeneration: () => generation,
      fetch: fetchSpy,
      apply: (value, _gen, checkStatus) => {
        if (checkStatus() !== "apply") return false;
        summary = value;
        return true;
      },
    });

    expect(outcome).toBe("applied");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(summary).toBe("user-a-inbox");
  });

  it("reloads instead of dropping when a generation-only reset happens mid-refresh", async () => {
    let generation = 1;
    const sequence = createRefreshSequence();
    let summary: string | null = null;
    let resolveFirst!: (value: string) => void;
    let call = 0;

    const pending = runGenerationAwareRefresh({
      sequence,
      getGeneration: () => generation,
      fetch: async (gen) => {
        call += 1;
        if (call === 1) {
          return new Promise<string>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return `fresh-summary-gen-${gen}`;
      },
      apply: (value, _gen, checkStatus) => {
        if (checkStatus() !== "apply") return false;
        summary = value;
        return true;
      },
    });

    // A cache reset bumps generation while the first fetch is in flight,
    // without starting a separate refresh token.
    generation = 2;
    resolveFirst("stale-summary-gen-1");

    expect(await pending).toBe("applied");
    expect(call).toBe(2);
    expect(summary).toBe("fresh-summary-gen-2");
  });
});
