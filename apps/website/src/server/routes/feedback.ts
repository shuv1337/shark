import {
  FEEDBACK_LIMIT_PER_DAY,
  FEEDBACK_LIMIT_PER_HOUR,
  feedbackCreateSchema,
  findBoardSecret,
} from "@hark/contracts";
import { and, count, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import { feedback } from "../db/schema";
import { newId } from "../lib/id";
import { notifyOps } from "../lib/ops";
import { type AgentEnv, requireApiToken } from "../middleware";

const HOUR_MS = 60 * 60 * 1000;

/**
 * A neutral sender label. Token and OAuth client display names are chosen by
 * whoever minted them and are never copied into reports or alerts; the token
 * ID (`tok_…`) is not a secret and lets the operator look the token up.
 */
function senderLabel(token: { id: string; oauthClientId: string | null }): string {
  return `${token.oauthClientId ? "OAuth client" : "agent token"} ${token.id}`;
}

/**
 * Bug reports and requests for the SHark operator, sent by agents (MCP
 * `feedback_submit`, `sharkctl feedback`). Any valid agent token may send;
 * reports are stored and forwarded to the operator's ops webhook when one is
 * configured.
 */
export const feedbackAgentRoute = new Hono<AgentEnv>()
  .use("*", requireApiToken)
  .post("/", async (c) => {
    const token = c.get("apiToken");
    const parsed = feedbackCreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid feedback", issues: parsed.error.issues }, 400);
    }
    const hit = findBoardSecret(parsed.data.message) ?? findBoardSecret(parsed.data.context);
    if (hit) {
      return c.json(
        { error: `Feedback looks like it contains a ${hit}; leave secrets out of reports` },
        422,
      );
    }
    const now = new Date();
    // Counting and inserting in one immediate transaction keeps concurrent
    // reports from overshooting the limits.
    const row = db.transaction((tx) => {
      const sentSince = (since: number) =>
        tx
          .select({ n: count() })
          .from(feedback)
          .where(and(eq(feedback.userId, token.userId), gte(feedback.createdAt, new Date(since))))
          .get()?.n ?? 0;
      if (
        sentSince(now.getTime() - HOUR_MS) >= FEEDBACK_LIMIT_PER_HOUR ||
        sentSince(now.getTime() - 24 * HOUR_MS) >= FEEDBACK_LIMIT_PER_DAY
      ) {
        return null;
      }
      const created = {
        id: newId("fb"),
        userId: token.userId,
        tokenId: token.id,
        client: senderLabel(token),
        kind: parsed.data.kind,
        message: parsed.data.message,
        context: parsed.data.context ?? null,
        createdAt: now,
      };
      tx.insert(feedback).values(created).run();
      return created;
    });
    if (!row) {
      return c.json(
        {
          error: `Feedback limit reached (${FEEDBACK_LIMIT_PER_HOUR} an hour, ${FEEDBACK_LIMIT_PER_DAY} a day).`,
          code: "rate_limited",
        },
        429,
      );
    }

    // The operator sees the account ID, not its email; they can look it up.
    void notifyOps({
      title: `SHark ${row.kind} report`,
      summary: row.message,
      body: [
        `From ${row.userId} via ${row.client} (${row.id})`,
        "",
        row.message,
        ...(row.context ? ["", "Context:", row.context] : []),
      ].join("\n"),
    });

    return c.json(
      {
        feedback: { id: row.id, kind: row.kind, createdAt: row.createdAt.toISOString() },
        message: "Sent to the SHark operator. Thanks!",
      },
      201,
    );
  });
