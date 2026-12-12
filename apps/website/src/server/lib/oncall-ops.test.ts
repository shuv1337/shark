import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const reported = vi.hoisted(() => [] as Array<[string, unknown]>);
vi.mock("./ops", () => ({
  reportServerError: (where: string, error: unknown) => {
    reported.push([where, error]);
  },
}));

const { db } = await import("../db");
const oncall = await import("./oncall");

type Outcome = unknown[] | Error | Promise<unknown[]>;

/** A drizzle-like select chain: a promise of `outcome` whose builder methods return itself. */
function chain(outcome: Outcome) {
  const settled = outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
  // Marks a rejection handled until the worker awaits it.
  settled.catch(() => undefined);
  const node = settled as Promise<unknown> & Record<string, unknown>;
  for (const method of ["from", "innerJoin", "leftJoin", "where", "orderBy", "limit"]) {
    node[method] = () => node;
  }
  return node;
}

/** Answers successive `db.select()` calls in order; later calls find no rows. */
function queueSelects(...outcomes: Outcome[]) {
  return vi
    .spyOn(db, "select")
    .mockImplementation((() => chain(outcomes.shift() ?? [])) as unknown as typeof db.select);
}

beforeEach(() => {
  reported.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("on-call worker ops reports", () => {
  it("reports a failed escalation and a failed page retry, and keeps going", async () => {
    const escalation = new Error("synthetic escalation failure");
    const retry = new Error("synthetic retry failure");
    queueSelects(
      [{ id: "page_due" }],
      escalation,
      [{ page: { id: "page_due", teamId: "team_1" }, groupName: "Primary", userId: "user_1" }],
      retry,
    );
    await oncall.processDueEscalations(new Date());
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["[oncall] Escalation failed", "Error"],
      ["[oncall] Page retry failed", "Error"],
    ]);
    expect(reported).toEqual([
      ["On-call escalation", escalation],
      ["On-call page retry", retry],
    ]);
  });

  it("reports a failed worker tick once, even when ticks overlap", async () => {
    let fail: (error: Error) => void = () => undefined;
    const pending = new Promise<unknown[]>((_, reject) => {
      fail = reject;
    });
    const select = queueSelects(pending);
    const first = oncall.processOncallWork();
    const second = oncall.processOncallWork();
    expect(select).toHaveBeenCalledTimes(1);
    const failure = new Error("synthetic tick failure");
    fail(failure);
    await Promise.all([first, second]);
    expect(reported).toEqual([["On-call worker", failure]]);
    expect(vi.mocked(console.error).mock.calls).toEqual([["[oncall] Worker tick failed", "Error"]]);

    // The in-flight guard clears, so the next tick runs again: it queries due escalations,
    // escalates the one it finds, and goes on to the undelivered-page retry pass.
    const escalation = new Error("synthetic escalation failure after recovery");
    select.mockClear();
    const next = queueSelects([{ id: "page_after" }], escalation, []);
    await oncall.processOncallWork();
    expect(next).toHaveBeenCalledTimes(3);
    expect(reported).toEqual([
      ["On-call worker", failure],
      ["On-call escalation", escalation],
    ]);
  });
});
