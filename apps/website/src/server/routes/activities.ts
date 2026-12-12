import { createHash } from "node:crypto";
import {
  type BillingDto,
  type InteractiveLiveActivityStyle,
  LIVE_ACTIVITY_DEFAULT_STALE_AFTER_SECONDS,
  LIVE_ACTIVITY_END_FIELDS,
  LIVE_ACTIVITY_SCHEMA_VERSION,
  LIVE_ACTIVITY_STATUSES,
  LIVE_ACTIVITY_UPDATE_FIELDS,
  type LiveActivityDto,
  type LiveActivityMutationResponse,
  type LiveActivityProps,
  type LiveActivityStatus,
  liveActivityEndSchema,
  liveActivityPropsSchema,
  liveActivityRequestDiagnostic,
  liveActivityStartSchema,
  liveActivityStateDiagnostic,
  liveActivityUpdateSchema,
} from "@hark/contracts";
import {
  and,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { type Context, Hono } from "hono";
import { db, type Executor } from "../db";
import {
  apiToken,
  device,
  interaction,
  liveActivity,
  liveActivityDelivery,
  liveActivityDeliveryAttempt,
  liveActivityOperation,
  service,
  user as userTable,
} from "../db/schema";
import { env } from "../env";
import { isEmailAllowed } from "../lib/admission";
import { type AnalyticsEventName, failureBucket, track } from "../lib/analytics";
import {
  isInvalidApnsTokenReason,
  type LiveActivityApnsEvent,
  sendLiveActivityPush,
} from "../lib/apns";
import { checkNotificationAllowance, getBilling, trackNotification } from "../lib/billing";
import { errorClass } from "../lib/error-class";
import { newId } from "../lib/id";
import { createLiveActivityInteractionCredential } from "../lib/live-activity-interaction";
import { createLiveActivityRegistrationToken } from "../lib/live-activity-registration";
import {
  agentAdmission,
  agentWindowLimit,
  RATE_LIMIT_ERRORS,
  type RateAdmission,
  type RateWindow,
} from "../lib/rate-windows";
import { decryptLiveActivityToken } from "../lib/token";
import {
  type AgentEnv,
  type AuthedEnv,
  requireApiToken,
  requireAuth,
  requireScopes,
} from "../middleware";

export type ActivityRow = typeof liveActivity.$inferSelect;
export type DeliveryRow = typeof liveActivityDelivery.$inferSelect;
export type ActivityRequester =
  | { requesterTokenId: string; requesterServiceId?: never }
  | { requesterTokenId?: never; requesterServiceId: string };

const MISSING_UPDATE_TOKEN = "MissingUpdateToken";
const LIVE_ACTIVITY_STATES = ["starting", "active", "partial"];
const LIVE_DELIVERY_STATES = ["pending", "accepted", "active"];
// The reasons isInvalidApnsTokenReason accepts, for SQL predicates.
const INVALID_UPDATE_TOKEN_REASONS = ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"];

/**
 * Matches a stored end the delivery could not send for lack of a usable update token. Either no
 * token had registered yet, or APNs had rejected the previous one and sendDeliveryEvent kept
 * that reason without reaching APNs again, which leaves the attempt without an APNs status.
 */
function unsentTerminalDelivery() {
  return or(
    eq(liveActivityDelivery.lastApnsReason, MISSING_UPDATE_TOKEN),
    and(
      isNull(liveActivityDelivery.lastApnsStatus),
      inArray(liveActivityDelivery.lastApnsReason, INVALID_UPDATE_TOKEN_REASONS),
    ),
  );
}

/**
 * An ended delivery whose explicit end never reached the phone and can be replayed once its
 * native activity registers an update token. The end must have been attempted on this delivery
 * at the activity's end sequence: an implicit replacement end can stamp the same sequence on a
 * sibling delivery, but it never records an attempt, so it can never borrow another device's end.
 */
function unsentExplicitEnd() {
  return and(
    eq(liveActivity.status, "ended"),
    eq(liveActivityDelivery.status, "ended"),
    eq(liveActivityDelivery.lastEvent, "end"),
    unsentTerminalDelivery(),
    exists(
      db
        .select({ id: liveActivityDeliveryAttempt.id })
        .from(liveActivityDeliveryAttempt)
        .where(
          and(
            eq(liveActivityDeliveryAttempt.activityId, liveActivity.id),
            eq(liveActivityDeliveryAttempt.deliveryId, liveActivityDelivery.id),
            eq(liveActivityDeliveryAttempt.event, "end"),
            eq(liveActivityDeliveryAttempt.sequence, liveActivity.sequence),
          ),
        ),
    ),
  );
}

export function registrableLiveActivityDelivery(now: Date) {
  return and(
    gt(liveActivity.expiresAt, now),
    or(
      and(
        inArray(liveActivity.status, LIVE_ACTIVITY_STATES),
        inArray(liveActivityDelivery.status, LIVE_DELIVERY_STATES),
      ),
      and(
        unsentExplicitEnd(),
        or(
          isNull(liveActivityDelivery.updateTokenCiphertext),
          eq(liveActivityDelivery.endReplayClaim, "pending"),
        ),
      ),
    ),
  );
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function idempotencyKey(value: string | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 200 ? normalized : null;
}

export function toLiveActivityDto(row: ActivityRow): LiveActivityDto {
  return {
    id: row.id,
    key: row.key,
    props: liveActivityPropsSchema.parse(row.props),
    status: row.status as LiveActivityStatus,
    sequence: row.sequence,
    accepted: row.acceptedCount,
    failed: row.failedCount,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

const TERMINAL_LIVE_ACTIVITY_STATUSES = ["failed", "ended", "expired"] as const;
type TerminalLiveActivityStatus = (typeof TERMINAL_LIVE_ACTIVITY_STATUSES)[number];

function isLiveActivityStatus(status: string): status is LiveActivityStatus {
  return (LIVE_ACTIVITY_STATUSES as readonly string[]).includes(status);
}

function terminalLiveActivityStatus(status: string): TerminalLiveActivityStatus | undefined {
  if (!isLiveActivityStatus(status)) return undefined;
  switch (status) {
    case "failed":
    case "ended":
    case "expired":
      return status;
    case "starting":
    case "active":
    case "partial":
      return undefined;
    default: {
      const unexpected: never = status;
      return unexpected;
    }
  }
}

/** 409 body for an update or end that arrives after the activity has left the live set. */
export function terminalLiveActivityConflict(row: ActivityRow): {
  error: string;
  status?: TerminalLiveActivityStatus;
  endedAt: string | null;
  expiresAt: string;
  diagnostic: string;
  activity: LiveActivityDto;
} {
  const activity = toLiveActivityDto(row);
  const status = terminalLiveActivityStatus(row.status);
  return {
    error: status
      ? `Live Activity is already terminal (${status})`
      : "Live Activity is already terminal",
    ...(status ? { status } : {}),
    endedAt: activity.endedAt,
    expiresAt: activity.expiresAt,
    diagnostic: liveActivityStateDiagnostic(row.status),
    activity,
  };
}

export function invalidLiveActivityBody(
  error: string,
  issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>,
  value: unknown,
  allowedFields: readonly string[],
) {
  return {
    error,
    diagnostic: liveActivityRequestDiagnostic(issues, value, allowedFields),
    issues,
  };
}

export async function expireLiveActivity(row: ActivityRow): Promise<ActivityRow> {
  if (!["starting", "active", "partial"].includes(row.status) || row.expiresAt > new Date()) {
    return row;
  }
  const now = new Date();
  const [updated] = await db
    .update(liveActivity)
    .set({ status: "expired", endedAt: now, updatedAt: now })
    .where(
      and(
        eq(liveActivity.id, row.id),
        inArray(liveActivity.status, ["starting", "active", "partial"]),
        lte(liveActivity.expiresAt, now),
      ),
    )
    .returning();
  return updated ?? row;
}

async function ownedActivity(
  tokenId: string,
  identifier: string,
): Promise<ActivityRow | undefined> {
  // Keys are reusable once an activity ends, so an identifier can match one
  // live activity plus any number of terminal ones. Prefer the live match,
  // then the most recently created terminal one.
  const [row] = await db
    .select()
    .from(liveActivity)
    .where(
      and(
        eq(liveActivity.requesterTokenId, tokenId),
        or(eq(liveActivity.id, identifier), eq(liveActivity.key, identifier)),
        isNull(liveActivity.interactionId),
      ),
    )
    .orderBy(
      desc(inArray(liveActivity.status, ["starting", "active", "partial"])),
      desc(liveActivity.createdAt),
    )
    .limit(1);
  return row ? expireLiveActivity(row) : undefined;
}

/**
 * Shared per-minute budget for the whole agent surface: Live Activity
 * operations, interactions, one-shot agent notifications, and pages count
 * against the same per-token and per-account windows (see `rate-windows.ts`).
 * On its own this is check-then-act; paths that record the counted row repeat
 * the check with `agentWindowLimit` in the transaction that inserts it.
 */
export function agentRateLimit(
  token: { id: string; userId: string },
  limits: BillingDto["limits"],
): { error: string; retryAfterSeconds: 60 } | null {
  const refused = agentWindowLimit(db, token, limits);
  return refused ? { error: RATE_LIMIT_ERRORS[refused], retryAfterSeconds: 60 } : null;
}

/**
 * The advisory early check: answers 429 before any side effect. It does not
 * reserve capacity, so a path that records counted work must repeat the check
 * in the transaction that inserts the row.
 */
export async function enforceAgentRateLimit(
  token: AgentEnv["Variables"]["apiToken"],
  owner: AuthedEnv["Variables"]["user"],
): Promise<{ error: string; retryAfterSeconds: 60 } | null> {
  const billing = await getBilling(owner, true);
  return agentRateLimit(token, billing.limits);
}

type PushResult = Awaited<ReturnType<typeof sendLiveActivityPush>>;
/** The credential a push actually used. Never logged or persisted. */
type SentCredential = { token: string; environment: string };
type DeliveryPush = { result: PushResult; credential: SentCredential | null };

/** Whether a stored credential is still the one that was sent (ciphertexts differ per write). */
function storesCredential(
  ciphertext: string | null | undefined,
  environment: string | null | undefined,
  sent: SentCredential | null,
): boolean {
  if (!sent || !ciphertext || environment !== sent.environment) return false;
  try {
    return decryptLiveActivityToken(ciphertext) === sent.token;
  } catch {
    return false;
  }
}

async function sendAndRecordDelivery(
  row: ActivityRow,
  delivery: DeliveryRow,
  operationId: string,
  eventName: LiveActivityApnsEvent,
  requester: ActivityRequester,
) {
  const { result, credential } = await sendDeliveryEvent(row, delivery, eventName);
  const { id: activityId, sequence } = row;
  const now = new Date();
  // Status 0 is a result SHark produced without reaching APNs, so it must not clear a token.
  const rejected = result.status !== 0 && isInvalidApnsTokenReason(result.reason);
  const record = (tx: Executor) => {
    // The push was in flight outside this transaction: another request may have
    // ended, replaced, or rotated this delivery since. Decide from the current row.
    const current = tx
      .select({
        status: liveActivityDelivery.status,
        endReplayClaim: liveActivityDelivery.endReplayClaim,
        lastEvent: liveActivityDelivery.lastEvent,
        lastSequence: liveActivityDelivery.lastSequence,
        endedAt: liveActivityDelivery.endedAt,
        environment: liveActivityDelivery.environment,
        updateTokenCiphertext: liveActivityDelivery.updateTokenCiphertext,
      })
      .from(liveActivityDelivery)
      .innerJoin(device, eq(device.id, liveActivityDelivery.deviceId))
      .where(eq(liveActivityDelivery.id, delivery.id))
      .get();
    // Unregister deletes the delivery. A superseded replay no longer owns a result.
    if (!current || (eventName === "end" && current.endReplayClaim !== delivery.endReplayClaim)) {
      return null;
    }
    tx.insert(liveActivityDeliveryAttempt)
      .values({
        id: newId("laa"),
        activityId,
        deliveryId: delivery.id,
        operationId,
        ...requester,
        event: eventName,
        sequence,
        apnsStatus: result.status || null,
        apnsReason: result.reason,
        apnsId: result.apnsId,
        createdAt: now,
      })
      .run();

    // APNs rejected the credential it was sent. Clear it only while it is still the stored
    // one: a token rotated (or re-registered elsewhere) during the push survives.
    let clearUpdateToken = false;
    if (rejected && eventName === "start") {
      const target = tx
        .select({
          token: device.liveActivityPushToStartTokenCiphertext,
          environment: device.liveActivityTokenEnvironment,
        })
        .from(device)
        .where(eq(device.id, delivery.deviceId))
        .get();
      if (storesCredential(target?.token, target?.environment, credential)) {
        tx.update(device)
          .set({
            liveActivityPushToStartTokenCiphertext: null,
            liveActivityTokenEnvironment: null,
            liveActivitySchemaVersion: null,
            liveActivityTokenUpdatedAt: null,
          })
          .where(eq(device.id, delivery.deviceId))
          .run();
      }
    } else if (rejected) {
      clearUpdateToken = storesCredential(
        current.updateTokenCiphertext,
        current.environment,
        credential,
      );
    }

    const outcome = {
      lastEvent: eventName,
      lastSequence: sequence,
      lastApnsStatus: result.status || null,
      lastApnsReason: result.reason,
      lastApnsId: result.apnsId,
      lastAttemptAt: now,
    };
    const live = LIVE_DELIVERY_STATES.includes(current.status);
    let set: Partial<typeof liveActivityDelivery.$inferInsert> = {};
    if (eventName === "end") {
      // An explicit end owns its outcome on a live delivery, or on one a cleanup released
      // without a terminal marker of its own. It never overrides another end's marker or
      // an ownership revocation.
      const owns =
        live ||
        (current.status === "ended" &&
          (current.lastEvent !== "end" || current.lastSequence === sequence));
      if (owns) {
        set = {
          ...outcome,
          status: "ended",
          endReplayClaim: null,
          endedAt: current.endedAt ?? now,
        };
      }
    } else if (eventName === "start" && !result.accepted && current.status === "active") {
      // The native activity registered its token, so it exists on the phone: a late start
      // failure leaves the delivery and any later event's outcome alone.
    } else if (live) {
      // A late start or update never reopens a terminal delivery; on a live one it never
      // replaces a newer event's outcome.
      set = {
        status: result.accepted
          ? current.status === "active"
            ? "active"
            : "accepted"
          : eventName === "start"
            ? "failed"
            : current.status,
        ...(sequence >= current.lastSequence && current.lastEvent !== "end" ? outcome : {}),
      };
    }
    if (clearUpdateToken) {
      set = { ...set, updateTokenCiphertext: null, updateTokenUpdatedAt: null };
    }
    if (Object.keys(set).length !== 0) {
      tx.update(liveActivityDelivery)
        .set({ ...set, updatedAt: now })
        .where(eq(liveActivityDelivery.id, delivery.id))
        .run();
    }
    // A replay must commit the attempt, claim release and both sets of totals together.
    const replay =
      eventName === "end" && delivery.endReplayClaim
        ? settleEnd(tx, row, operationId).result
        : null;
    return { result, replay };
  };
  if (eventName !== "start") return db.transaction(record);

  // Each target has one start sender. Publish its receipt and count together,
  // so a sibling still in flight cannot leave the operation behind its attempts.
  let countWriteFailed = false;
  try {
    return db.transaction((tx) => {
      const receipt = record(tx);
      if (!receipt) return null;
      try {
        tx.update(liveActivityOperation)
          .set({
            acceptedCount: sql`${liveActivityOperation.acceptedCount} + ${result.accepted ? 1 : 0}`,
            failedCount: sql`${liveActivityOperation.failedCount} + ${result.accepted ? 0 : 1}`,
          })
          .where(eq(liveActivityOperation.id, operationId))
          .run();
      } catch (error) {
        countWriteFailed = true;
        throw error;
      }
      return receipt;
    });
  } catch (error) {
    // The transaction rolled back. If only the aggregate write failed, retain
    // the real APNs result for reconciliation, without sending a second push.
    if (countWriteFailed) db.transaction(record);
    throw error;
  }
}

async function sendDeliveryEvent(
  row: ActivityRow,
  delivery: DeliveryRow,
  eventName: LiveActivityApnsEvent,
): Promise<DeliveryPush> {
  const props = liveActivityPropsSchema.parse(row.props);
  const linkedInteraction = props.interaction
    ? await db
        .select()
        .from(interaction)
        .where(eq(interaction.id, props.interaction.id))
        .limit(1)
        .then((rows) => rows[0])
    : undefined;
  if (
    eventName === "start" &&
    linkedInteraction &&
    (linkedInteraction.status !== "pending" || linkedInteraction.expiresAt <= new Date())
  ) {
    return {
      result: { status: 0, apnsId: null, reason: "InteractionTerminal", accepted: false },
      credential: null,
    };
  }
  let encryptedToken: string | null;
  if (eventName === "start") {
    const [target] = await db
      .select({ token: device.liveActivityPushToStartTokenCiphertext })
      .from(device)
      .where(eq(device.id, delivery.deviceId))
      .limit(1);
    encryptedToken = target?.token ?? null;
  } else {
    encryptedToken = delivery.updateTokenCiphertext;
  }
  if (!encryptedToken) {
    // A token APNs rejected is not pending. Keep reporting that rejection until a new one registers.
    const invalidated = isInvalidApnsTokenReason(delivery.lastApnsReason)
      ? delivery.lastApnsReason
      : null;
    return {
      result: {
        status: 0,
        apnsId: null,
        reason:
          eventName === "start" ? "MissingPushToStartToken" : (invalidated ?? MISSING_UPDATE_TOKEN),
        accepted: false,
      },
      credential: null,
    };
  }
  let credential: SentCredential | null = null;
  try {
    credential = {
      token: decryptLiveActivityToken(encryptedToken),
      environment: delivery.environment,
    };
    const result = await sendLiveActivityPush(
      credential.token,
      delivery.environment as "sandbox" | "production",
      {
        event: eventName,
        props,
        timestamp: row.apnsTimestamp,
        ...(eventName === "start"
          ? {
              attributes: {
                tokenRegistrationURL: `${env.APP_URL.replace(/\/$/, "")}/api/live-activity/update-token`,
                tokenRegistrationToken: createLiveActivityRegistrationToken(
                  delivery.id,
                  row.id,
                  row.expiresAt,
                ),
                deliveryId: delivery.id,
                ...(linkedInteraction
                  ? {
                      harkInteractionId: linkedInteraction.id,
                      harkInteractionCredential: createLiveActivityInteractionCredential({
                        interactionId: linkedInteraction.id,
                        deliveryId: delivery.id,
                        deviceId: delivery.deviceId,
                        actionDigest: linkedInteraction.actionDigest,
                        expiresAt: linkedInteraction.expiresAt,
                      }),
                      harkInteractionDeviceId: delivery.deviceId,
                    }
                  : {}),
              },
            }
          : {}),
        ...(row.staleAt ? { staleDate: Math.floor(row.staleAt.getTime() / 1000) } : {}),
        ...(row.dismissalAt ? { dismissalDate: Math.floor(row.dismissalAt.getTime() / 1000) } : {}),
      },
      10,
    );
    return { result, credential };
  } catch (error) {
    return {
      result: {
        status: 0,
        apnsId: null,
        reason: error instanceof Error ? error.message : "DeliveryFailed",
        accepted: false,
      },
      credential,
    };
  }
}

async function sendDeliveries(
  row: ActivityRow,
  deliveries: DeliveryRow[],
  operationId: string,
  eventName: LiveActivityApnsEvent,
  requester: ActivityRequester,
): Promise<PushResult[]> {
  const sends = deliveries.map((delivery) =>
    sendAndRecordDelivery(row, delivery, operationId, eventName, requester),
  );
  try {
    const recorded = await Promise.all(sends);
    return recorded.flatMap((attempt) => (attempt ? [attempt.result] : []));
  } catch (error) {
    // Keep ownership until all siblings have finished recording their results.
    if (eventName === "start") await Promise.allSettled(sends);
    throw error;
  }
}

function summarizeDeliveries(results: { accepted: boolean; reason: string | null }[]) {
  return {
    accepted: results.filter((result) => result.accepted).length,
    failed: results.filter((result) => !result.accepted).length,
    errors: [...new Set(results.flatMap((result) => (result.reason ? [result.reason] : [])))],
  };
}

export async function dispatchLiveActivity(
  row: ActivityRow,
  deliveries: DeliveryRow[],
  operationId: string,
  eventName: "start" | "update",
  requester: ActivityRequester,
) {
  const results = await sendDeliveries(row, deliveries, operationId, eventName, requester);
  return {
    ...summarizeDeliveries(results),
    updateTokenPending: eventName === "update" && isUpdateTokenPending(results),
  };
}

// One process owns dispatch for this SQLite file. Registration, PATCH and END
// can all change the stored status while the original start is still sending.
const startsInFlight = new Set<string>();

export async function dispatchLiveActivityStart(
  row: ActivityRow,
  deliveries: DeliveryRow[],
  operationId: string,
  requester: ActivityRequester,
  ended: ReplacedDelivery[] = [],
  now = new Date(),
) {
  startsInFlight.add(row.id);
  try {
    if (ended.length) await sendReplacementEnds(ended, now);
    const result = await dispatchLiveActivity(row, deliveries, operationId, "start", requester);
    const updated = recordActivityDispatch(row, "start", deliveries, result, now);
    return { row: updated, result };
  } catch (error) {
    // The new start is already committed even if a replacement end failed before dispatch.
    try {
      db.transaction((tx) =>
        reconcileInterruptedStarts(tx, new Date(), { kind: "dispatch", activityId: row.id }),
      );
    } catch (repairError) {
      console.error("[live-activity] Start reconciliation failed", errorClass(repairError));
    }
    throw error;
  } finally {
    startsInFlight.delete(row.id);
  }
}

function latestDeliveryOutcomes(tx: Executor, activityId: string, operationId: string) {
  const attempts = tx
    .select({
      deliveryId: liveActivityDeliveryAttempt.deliveryId,
      status: liveActivityDeliveryAttempt.apnsStatus,
      reason: liveActivityDeliveryAttempt.apnsReason,
    })
    .from(liveActivityDeliveryAttempt)
    .where(
      and(
        eq(liveActivityDeliveryAttempt.activityId, activityId),
        eq(liveActivityDeliveryAttempt.operationId, operationId),
      ),
    )
    .orderBy(sql`rowid`)
    .all();
  const latest = new Map(attempts.map((attempt) => [attempt.deliveryId, attempt]));
  return [...latest.values()].map((attempt) => ({
    deliveryId: attempt.deliveryId,
    accepted: attempt.status === 200,
    reason: attempt.reason,
  }));
}

export async function dispatchLiveActivityEnd(
  row: ActivityRow,
  deliveries: DeliveryRow[],
  operationId: string,
  requester: ActivityRequester,
) {
  await sendDeliveries(row, deliveries, operationId, "end", requester);
  return db.transaction((tx) => settleEnd(tx, row, operationId));
}

function settleEnd(tx: Executor, row: ActivityRow, operationId: string) {
  const outcomes = latestDeliveryOutcomes(tx, row.id, operationId);
  const result = {
    ...summarizeDeliveries(outcomes),
    updateTokenPending: isUpdateTokenPending(outcomes),
  };
  const counts = { acceptedCount: result.accepted, failedCount: result.failed };
  tx.update(liveActivityOperation)
    .set(counts)
    .where(eq(liveActivityOperation.id, operationId))
    .run();
  const updated = tx
    .update(liveActivity)
    .set(counts)
    .where(
      and(
        eq(liveActivity.id, row.id),
        eq(liveActivity.sequence, row.sequence),
        eq(liveActivity.status, "ended"),
      ),
    )
    .returning()
    .get();
  return { updated: updated ?? row, result };
}

/**
 * Records a dispatch's outcome on its activity once the pushes return. The pushes ran outside
 * any transaction, so this re-reads the activity: a terminal activity absorbs the result
 * unchanged, and a newer operation's sequence, props, and counts are never overwritten. A start
 * whose sequence was superseded by a token-pending update still settles a `starting` activity
 * from its deliveries' current statuses. Returns the fresh activity, for the response.
 */
export function recordActivityDispatch(
  row: ActivityRow,
  eventName: "start" | "update",
  deliveries: readonly DeliveryRow[],
  result: { accepted: number; failed: number },
  updatedAt?: Date,
): ActivityRow {
  return db.transaction((tx) => {
    const current = tx.select().from(liveActivity).where(eq(liveActivity.id, row.id)).get();
    if (!current) return row;
    const counts = {
      acceptedCount: result.accepted,
      failedCount: result.failed,
      ...(updatedAt ? { updatedAt } : {}),
    };
    const write = (values: Partial<typeof liveActivity.$inferInsert>) =>
      tx
        .update(liveActivity)
        .set(values)
        .where(
          and(
            eq(liveActivity.id, current.id),
            eq(liveActivity.sequence, current.sequence),
            eq(liveActivity.status, current.status),
          ),
        )
        .returning()
        .get() ?? current;
    if (!LIVE_ACTIVITY_STATES.includes(current.status)) return current;
    if (eventName === "update") {
      if (current.sequence !== row.sequence) return current;
      const retryable = deliveries.some((delivery) =>
        LIVE_DELIVERY_STATES.includes(delivery.status),
      );
      const status =
        result.accepted === 0
          ? retryable
            ? current.status
            : "failed"
          : result.failed > 0
            ? "partial"
            : "active";
      return write({ status, ...counts });
    }
    const statuses = tx
      .select({ status: liveActivityDelivery.status })
      .from(liveActivityDelivery)
      .where(eq(liveActivityDelivery.activityId, current.id))
      .all()
      .map((delivery) => delivery.status);
    if (statuses.includes("pending")) {
      // A retry can repair the current start's totals before startup releases
      // abandoned targets. Leave the lifecycle and any newer operation alone.
      if (current.sequence !== row.sequence) return current;
      if (current.acceptedCount === result.accepted && current.failedCount === result.failed) {
        return current;
      }
      return write(counts);
    }
    const live = statuses.some((status) => status === "accepted" || status === "active");
    const status = !live ? "failed" : statuses.includes("failed") ? "partial" : "active";
    if (current.sequence === row.sequence) return write({ status, ...counts });
    if (current.status === "starting") return write({ status });
    return current;
  });
}

/**
 * True only when every attempt failed because the update token has not arrived.
 * No attempts means nothing live was dispatched. A failure with no reason, or any
 * other reason, is not waiting on a token. `accepted` is true only for APNs 200.
 */
export function isUpdateTokenPending(
  attempts: readonly { accepted: boolean; reason: string | null }[],
): boolean {
  return (
    attempts.length > 0 &&
    attempts.every((attempt) => !attempt.accepted && attempt.reason === MISSING_UPDATE_TOKEN)
  );
}

export function operationUpdateTokenPending(operation: {
  id: string;
  activityId: string;
  event: string;
}): boolean {
  if (operation.event !== "update" && operation.event !== "end") return false;
  return isUpdateTokenPending(latestDeliveryOutcomes(db, operation.activityId, operation.id));
}

function idempotentMutationResponse(replay: {
  operation: typeof liveActivityOperation.$inferSelect;
  row: ActivityRow;
}): LiveActivityMutationResponse {
  const updateTokenPending = operationUpdateTokenPending(replay.operation);
  return {
    activity: toLiveActivityDto(replay.row),
    accepted: replay.operation.acceptedCount,
    failed: replay.operation.failedCount,
    idempotent: true,
    ...(updateTokenPending ? { updateTokenPending: true, message: MISSING_UPDATE_TOKEN } : {}),
  };
}

/**
 * Claim exactly one registered token for an explicit missed end. SQLite serializes the
 * eligibility check and claim. A fresh registration after token invalidation supersedes
 * the claim, so a late completion can no longer publish an attempt or clear that token.
 */
export async function replayLateTerminalDelivery(activityId: string, deliveryId: string) {
  const claim = newId("lar");
  const candidate = db.transaction((tx) => {
    const target = tx
      .select({
        activity: liveActivity,
        operationId: liveActivityOperation.id,
        email: userTable.email,
      })
      .from(liveActivityDelivery)
      .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
      .innerJoin(
        liveActivityOperation,
        and(
          eq(liveActivityOperation.activityId, liveActivity.id),
          eq(liveActivityOperation.sequence, liveActivity.sequence),
          eq(liveActivityOperation.event, "end"),
        ),
      )
      .innerJoin(device, eq(device.id, liveActivityDelivery.deviceId))
      .innerJoin(userTable, eq(userTable.id, liveActivity.userId))
      .where(
        and(
          eq(liveActivity.id, activityId),
          eq(liveActivityDelivery.id, deliveryId),
          eq(device.userId, liveActivity.userId),
          eq(device.active, true),
          gt(liveActivity.expiresAt, new Date()),
          unsentExplicitEnd(),
          isNotNull(liveActivityDelivery.updateTokenCiphertext),
          eq(liveActivityDelivery.endReplayClaim, "pending"),
        ),
      )
      .get();
    if (!target || !isEmailAllowed(target.email)) return null;
    const delivery = tx
      .update(liveActivityDelivery)
      .set({ endReplayClaim: claim })
      .where(
        and(
          eq(liveActivityDelivery.id, deliveryId),
          eq(liveActivityDelivery.endReplayClaim, "pending"),
        ),
      )
      .returning()
      .get();
    return delivery ? { ...target, delivery } : null;
  });
  if (!candidate) return null;

  const { activity, operationId, delivery } = candidate;
  const requester: ActivityRequester = activity.requesterTokenId
    ? { requesterTokenId: activity.requesterTokenId }
    : { requesterServiceId: activity.requesterServiceId as string };
  try {
    const recorded = await sendAndRecordDelivery(activity, delivery, operationId, "end", requester);
    return recorded?.replay ?? null;
  } catch (error) {
    db.update(liveActivityDelivery)
      .set({ endReplayClaim: "pending" })
      .where(
        and(
          eq(liveActivityDelivery.id, deliveryId),
          eq(liveActivityDelivery.endReplayClaim, claim),
        ),
      )
      .run();
    throw error;
  }
}

async function replayPendingEnds(activityId?: string) {
  const pending = db
    .select({ activityId: liveActivityDelivery.activityId, deliveryId: liveActivityDelivery.id })
    .from(liveActivityDelivery)
    .where(
      and(
        eq(liveActivityDelivery.endReplayClaim, "pending"),
        activityId ? eq(liveActivityDelivery.activityId, activityId) : undefined,
      ),
    )
    .all();
  for (const row of pending) {
    try {
      await replayLateTerminalDelivery(row.activityId, row.deliveryId);
    } catch (error) {
      if (activityId !== undefined) throw error;
      // The failed claim is pending again. Keep unrelated startup replays moving.
      console.error("[live-activity] End replay failed", errorClass(error));
    }
  }
}

export async function replayOperationResult(operation: typeof liveActivityOperation.$inferSelect) {
  if (operation.event === "end") await replayPendingEnds(operation.activityId);
  return db
    .select({ operation: liveActivityOperation, row: liveActivity })
    .from(liveActivityOperation)
    .innerJoin(liveActivity, eq(liveActivity.id, liveActivityOperation.activityId))
    .where(eq(liveActivityOperation.id, operation.id))
    .get();
}

/** Read the current activity status and its start counts in the same transaction. */
export function replayStart({ id: activityId }: Pick<ActivityRow, "id">) {
  return db.transaction((tx) => {
    // A failed settlement can leave pending rows after the sender has exited.
    const processing = startsInFlight.has(activityId);
    if (!processing) reconcileInterruptedStarts(tx, new Date(), { kind: "retry", activityId });
    const replay = tx
      .select({
        row: liveActivity,
        accepted: liveActivityOperation.acceptedCount,
        failed: liveActivityOperation.failedCount,
      })
      .from(liveActivityOperation)
      .innerJoin(liveActivity, eq(liveActivity.id, liveActivityOperation.activityId))
      .where(
        and(
          eq(liveActivityOperation.activityId, activityId),
          eq(liveActivityOperation.event, "start"),
        ),
      )
      .get();
    if (!replay) throw new Error("Missing Live Activity start operation");
    return {
      row: replay.row,
      counts: { accepted: replay.accepted, failed: replay.failed },
      status: processing ? (202 as const) : (200 as const),
      extras: {
        idempotent: true as const,
        ...(processing ? { message: "The original request is still processing." } : {}),
      },
    };
  });
}

function idempotentStartResponse(c: Context, existing: ActivityRow) {
  const { row, counts, status, extras } = replayStart(existing);
  return c.json<LiveActivityMutationResponse>(
    { activity: toLiveActivityDto(row), ...counts, ...extras },
    status,
  );
}

// A real follow-up reached APNs with a registered update token. Migration 0033
// retains that evidence after unregister deletes the delivery and its pin.
// A local MissingUpdateToken result has no APNs status and proves nothing.
function registeredStartTargets(tx: Executor, activityId: string | typeof liveActivity.id) {
  return tx
    .select({ id: liveActivityDelivery.id })
    .from(liveActivityDelivery)
    .where(
      and(
        eq(liveActivityDelivery.activityId, activityId),
        or(
          eq(liveActivityDelivery.status, "active"),
          isNotNull(liveActivityDelivery.nativeActivityId),
          isNotNull(liveActivityDelivery.updateTokenUpdatedAt),
        ),
      ),
    )
    .union(
      tx
        .select({ id: liveActivityDeliveryAttempt.deliveryId })
        .from(liveActivityDeliveryAttempt)
        .where(
          and(
            eq(liveActivityDeliveryAttempt.activityId, activityId),
            inArray(liveActivityDeliveryAttempt.event, ["update", "end"]),
            isNotNull(liveActivityDeliveryAttempt.apnsStatus),
          ),
        ),
    );
}

function interruptedStartOutcome(tx: Executor, activityId: string, operationId: string) {
  const outcomes = latestDeliveryOutcomes(tx, activityId, operationId);
  const counted = new Set(outcomes.map((outcome) => outcome.deliveryId));
  for (const { id } of registeredStartTargets(tx, activityId).all()) {
    if (counted.has(id)) continue;
    outcomes.push({ deliveryId: id, accepted: true, reason: null });
    counted.add(id);
  }
  const deliveries = tx
    .select({ id: liveActivityDelivery.id })
    .from(liveActivityDelivery)
    .where(eq(liveActivityDelivery.activityId, activityId))
    .all();
  for (const { id } of deliveries) {
    if (!counted.has(id)) {
      outcomes.push({ deliveryId: id, accepted: false, reason: "StartInterrupted" });
    }
  }
  return summarizeDeliveries(outcomes);
}

/** A late registration can replace an inferred interruption, never a real start receipt. */
export function reconcileRegisteredStart(
  tx: Executor,
  now: Date,
  before: Pick<DeliveryRow, "activityId" | "nativeActivityId" | "updateTokenUpdatedAt"> & {
    deliveryId: string;
  },
) {
  const { activityId, deliveryId } = before;
  // A live sender will either record its receipt or reconcile after all sends finish.
  if (startsInFlight.has(activityId)) return;
  const evidence = tx
    .selectDistinct({ event: liveActivityDeliveryAttempt.event })
    .from(liveActivityDeliveryAttempt)
    .where(
      and(
        eq(liveActivityDeliveryAttempt.activityId, activityId),
        eq(liveActivityDeliveryAttempt.deliveryId, deliveryId),
        or(
          eq(liveActivityDeliveryAttempt.event, "start"),
          isNotNull(liveActivityDeliveryAttempt.apnsStatus),
        ),
      ),
    )
    .all();
  if (evidence.some(({ event }) => event === "start")) return;
  const first =
    before.nativeActivityId === null &&
    before.updateTokenUpdatedAt === null &&
    evidence.length === 0;
  reconcileInterruptedStarts(tx, now, { kind: "registration", activityId, first });
}

/** Rebuild start totals independently of the current activity sequence and status. */
function reconcileInterruptedStarts(
  tx: Executor,
  now: Date,
  source:
    | { kind: "startup" }
    | { kind: "dispatch" | "retry"; activityId: string }
    | { kind: "registration"; activityId: string; first: boolean },
) {
  const firstRegistration = source.kind === "registration" && source.first;
  // A sibling PATCH can advance the activity before every start finishes.
  const pendingTarget = tx
    .select({ id: liveActivityDelivery.id })
    .from(liveActivityDelivery)
    .where(
      and(
        eq(liveActivityDelivery.activityId, liveActivity.id),
        eq(liveActivityDelivery.status, "pending"),
      ),
    );
  const startReceipt = and(
    eq(liveActivityDeliveryAttempt.activityId, liveActivity.id),
    eq(liveActivityDeliveryAttempt.operationId, liveActivityOperation.id),
  );
  const receipts = tx
    .select({ id: liveActivityDeliveryAttempt.deliveryId })
    .from(liveActivityDeliveryAttempt)
    .where(startReceipt);
  const registered = registeredStartTargets(tx, liveActivity.id).as("registered_targets");
  // A #193 start may have counted every target but missed a late registration.
  // Only count the registration if this delivery has no authoritative start receipt.
  const inferred = tx
    .select({ id: registered.id })
    .from(registered)
    .where(notInArray(registered.id, receipts));
  const accepts = tx
    .select({ id: liveActivityDeliveryAttempt.deliveryId })
    .from(liveActivityDeliveryAttempt)
    .where(and(startReceipt, eq(liveActivityDeliveryAttempt.apnsStatus, 200)))
    .union(inferred)
    .as("start_accepts");
  const acceptedCount = tx.select({ count: count() }).from(accepts);
  const targets = tx
    .select({ id: liveActivityDelivery.id })
    .from(liveActivityDelivery)
    .where(eq(liveActivityDelivery.activityId, liveActivity.id))
    .union(receipts)
    .union(tx.select({ id: registered.id }).from(registered))
    .as("start_targets");
  const targetCount = tx.select({ count: count() }).from(targets);
  const interruptedStarts = tx
    .select({ activity: liveActivity, operation: liveActivityOperation })
    .from(liveActivity)
    .innerJoin(liveActivityOperation, eq(liveActivityOperation.activityId, liveActivity.id))
    .where(
      and(
        source.kind === "startup" ? undefined : eq(liveActivity.id, source.activityId),
        eq(liveActivityOperation.event, "start"),
        or(
          eq(liveActivity.status, "starting"),
          and(inArray(liveActivity.status, LIVE_ACTIVITY_STATES), exists(pendingTarget)),
          sql`${liveActivityOperation.acceptedCount} + ${liveActivityOperation.failedCount} < ${targetCount}`,
          and(
            gt(liveActivityOperation.failedCount, 0),
            firstRegistration
              ? undefined
              : sql`${liveActivityOperation.acceptedCount} < ${acceptedCount}`,
          ),
        ),
      ),
    )
    .all();
  for (const { activity, operation } of interruptedStarts) {
    const live = LIVE_ACTIVITY_STATES.includes(activity.status);
    if (live && (source.kind === "dispatch" || source.kind === "startup")) {
      tx.update(liveActivityDelivery)
        .set({ status: "failed", lastApnsReason: "StartInterrupted", updatedAt: now })
        .where(
          and(
            eq(liveActivityDelivery.activityId, activity.id),
            eq(liveActivityDelivery.status, "pending"),
          ),
        )
        .run();
    }
    const result = interruptedStartOutcome(tx, activity.id, operation.id);
    // Unregister can remove an inferred target before it leaves any follow-up
    // receipt. Preserve the settled totals for targets no longer in the union.
    const settled = operation.acceptedCount + operation.failedCount;
    if (result.accepted + result.failed < settled) {
      const newlyAccepted = firstRegistration && operation.failedCount > 0 ? 1 : 0;
      result.accepted = Math.max(operation.acceptedCount + newlyAccepted, result.accepted);
      result.failed = settled - result.accepted;
    }
    if (operation.acceptedCount !== result.accepted || operation.failedCount !== result.failed) {
      tx.update(liveActivityOperation)
        .set({ acceptedCount: result.accepted, failedCount: result.failed })
        .where(eq(liveActivityOperation.id, operation.id))
        .run();
    }
    if (!live) continue;
    if (activity.expiresAt <= now) {
      tx.update(liveActivity)
        .set({ status: "expired", endedAt: now, updatedAt: now })
        .where(and(eq(liveActivity.id, activity.id), eq(liveActivity.status, activity.status)))
        .run();
    } else {
      recordActivityDispatch(
        { ...activity, sequence: operation.sequence },
        "start",
        [],
        result,
        now,
      );
    }
  }
}

let recoveryInProgress: Promise<void> | undefined;

/** Sharing the startup pass keeps a concurrent caller from reclaiming an in-flight end. */
export function recoverLiveActivities(): Promise<void> {
  recoveryInProgress ??= recoverAtStartup().finally(() => {
    recoveryInProgress = undefined;
  });
  return recoveryInProgress;
}

/** Only at startup, before accepting requests. No start from the previous process is still running. */
async function recoverAtStartup() {
  db.transaction((tx) => {
    const now = new Date();
    reconcileInterruptedStarts(tx, now, { kind: "startup" });
    // Also recover registrations committed by older versions, before the claim column existed.
    const missed = tx
      .select({ id: liveActivityDelivery.id })
      .from(liveActivityDelivery)
      .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
      .where(
        and(
          unsentExplicitEnd(),
          gt(liveActivity.expiresAt, now),
          isNotNull(liveActivityDelivery.updateTokenCiphertext),
        ),
      );
    tx.update(liveActivityDelivery)
      .set({ endReplayClaim: "pending" })
      .where(inArray(liveActivityDelivery.id, missed))
      .run();
  });
  await replayPendingEnds();
}

type InteractionRow = typeof interaction.$inferSelect;
type DeviceRow = typeof device.$inferSelect;

export async function startInteractionLiveActivity(
  interactionRow: InteractionRow,
  targets: DeviceRow[],
  style: InteractiveLiveActivityStyle = "approval",
): Promise<{ activityId: string | null; accepted: number; failed: number; errors: string[] }> {
  const capableTargets = targets.filter(
    (target) =>
      target.liveActivityInteractionVersion === 1 &&
      target.liveActivityPushToStartTokenCiphertext &&
      target.liveActivitySchemaVersion === LIVE_ACTIVITY_SCHEMA_VERSION &&
      (target.liveActivityTokenEnvironment === "sandbox" ||
        target.liveActivityTokenEnvironment === "production"),
  );
  if (capableTargets.length === 0) {
    return { activityId: null, accepted: 0, failed: 0, errors: [] };
  }

  const now = new Date();
  const activityId = newId("act");
  const operationId = newId("lao");
  const approval = interactionRow.kind === "approval";
  const interactionKind = approval ? "approval" : "yes_no";
  const props = liveActivityPropsSchema.parse({
    schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
    activityId,
    title: interactionRow.title,
    status: "Approval needed",
    detail: interactionRow.prompt,
    updatedAt: now.toISOString(),
    symbol: "warning",
    privacyMode: "standard",
    accentColor: "#D35C46",
    style,
    interaction: {
      id: interactionRow.id,
      kind: interactionKind,
      prompt: interactionRow.prompt,
      primaryLabel: interactionRow.primaryLabel ?? (approval ? "Approve" : "Yes"),
      secondaryLabel: interactionRow.secondaryLabel ?? (approval ? "Deny" : "No"),
      primaryAction: approval ? "approve" : "yes",
      secondaryAction: approval ? "deny" : "no",
      state: "pending",
    },
  } satisfies LiveActivityProps);

  const created = db.transaction((tx) => {
    const activityRow = tx
      .insert(liveActivity)
      .values({
        id: activityId,
        userId: interactionRow.userId,
        requesterTokenId: interactionRow.requesterTokenId,
        requesterServiceId: interactionRow.requesterServiceId,
        interactionId: interactionRow.id,
        schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
        props,
        status: "starting",
        sequence: 0,
        apnsTimestamp: Math.floor(now.getTime() / 1000),
        expiresAt: interactionRow.expiresAt,
        staleAt: interactionRow.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    tx.insert(liveActivityOperation)
      .values({
        id: operationId,
        activityId,
        requesterTokenId: interactionRow.requesterTokenId,
        requesterServiceId: interactionRow.requesterServiceId,
        event: "start",
        props,
        sequence: 0,
        createdAt: now,
      })
      .run();
    const deliveries = capableTargets.map((target) =>
      tx
        .insert(liveActivityDelivery)
        .values({
          id: newId("lad"),
          activityId,
          deviceId: target.id,
          purpose: "interaction",
          status: "pending",
          environment: target.liveActivityTokenEnvironment as "sandbox" | "production",
          schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get(),
    );
    return { activityRow, deliveries };
  });

  const requester: ActivityRequester = interactionRow.requesterTokenId
    ? { requesterTokenId: interactionRow.requesterTokenId }
    : { requesterServiceId: interactionRow.requesterServiceId as string };
  const { result } = await dispatchLiveActivityStart(
    created.activityRow,
    created.deliveries,
    operationId,
    requester,
  );
  return { activityId, ...result };
}

function interactionOutcome(status: string): { title: string; detail: string } {
  if (status === "approved" || status === "yes") {
    return { title: status === "approved" ? "Approved" : "Yes", detail: "Sent to the agent." };
  }
  if (status === "denied" || status === "no") {
    return { title: status === "denied" ? "Denied" : "No", detail: "Sent to the agent." };
  }
  if (status === "expired") return { title: "Expired", detail: "No response was sent." };
  return { title: "Canceled", detail: "This request was canceled." };
}

export async function resolveInteractionLiveActivity(
  interactionRow: InteractionRow,
): Promise<void> {
  const [current] = await db
    .select()
    .from(liveActivity)
    .where(eq(liveActivity.interactionId, interactionRow.id))
    .limit(1);
  if (!current || !["starting", "active", "partial"].includes(current.status)) return;

  const now = new Date();
  const currentProps = liveActivityPropsSchema.parse(current.props);
  if (!currentProps.interaction) return;
  const outcome = interactionOutcome(interactionRow.status);
  const props = liveActivityPropsSchema.parse({
    ...currentProps,
    status: outcome.title,
    detail: outcome.detail,
    symbol:
      interactionRow.status === "approved" || interactionRow.status === "yes"
        ? "success"
        : "warning",
    updatedAt: now.toISOString(),
    interaction: { ...currentProps.interaction, state: interactionRow.status },
  });
  const operationId = newId("lao");
  const admitted = db.transaction((tx) => {
    const row = tx
      .update(liveActivity)
      .set({
        props,
        status: "ended",
        sequence: current.sequence + 1,
        apnsTimestamp: Math.max(Math.floor(now.getTime() / 1000), current.apnsTimestamp + 1),
        dismissalAt: new Date(now.getTime() + 30_000),
        updatedAt: now,
        endedAt: now,
      })
      .where(
        and(
          eq(liveActivity.id, current.id),
          eq(liveActivity.sequence, current.sequence),
          inArray(liveActivity.status, ["starting", "active", "partial"]),
        ),
      )
      .returning()
      .get();
    if (!row) return undefined;
    tx.insert(liveActivityOperation)
      .values({
        id: operationId,
        activityId: row.id,
        requesterTokenId: row.requesterTokenId,
        requesterServiceId: row.requesterServiceId,
        event: "end",
        props,
        sequence: row.sequence,
        createdAt: now,
      })
      .run();
    return { row, deliveries: liveDeliveries(tx, row.id) };
  });
  if (!admitted) return;

  const { row, deliveries } = admitted;
  const requester: ActivityRequester = row.requesterTokenId
    ? { requesterTokenId: row.requesterTokenId }
    : { requesterServiceId: row.requesterServiceId as string };
  await dispatchLiveActivityEnd(row, deliveries, operationId, requester);
}

export type BlockingDelivery = { activity: ActivityRow; delivery: DeliveryRow };

/**
 * Returns the live deliveries occupying any of the given devices, joined with
 * their activities. Deliveries belonging to expired or terminal activities are
 * lazily marked ended instead of being reported as blockers.
 */
export async function findBlockingDeliveries(
  deviceIds: string[],
  now: Date,
): Promise<BlockingDelivery[]> {
  if (deviceIds.length === 0) return [];
  const live = (item: BlockingDelivery) =>
    item.activity.expiresAt > now &&
    ["starting", "active", "partial"].includes(item.activity.status);
  return db.transaction((tx) => {
    const occupied = tx
      .select({ delivery: liveActivityDelivery, activity: liveActivity })
      .from(liveActivityDelivery)
      .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
      .where(
        and(
          inArray(liveActivityDelivery.deviceId, deviceIds),
          inArray(liveActivityDelivery.status, ["pending", "accepted", "active"]),
          isNull(liveActivity.interactionId),
        ),
      )
      .all();
    const expired = occupied.filter((item) => !live(item)).map((item) => item.delivery.id);
    if (expired.length > 0) {
      // A marker-free release: an explicit end still in flight for this delivery keeps
      // ownership of its outcome, and an existing end time is never moved.
      tx.update(liveActivityDelivery)
        .set({
          status: "ended",
          endedAt: sql`coalesce(${liveActivityDelivery.endedAt}, ${now.getTime()})`,
          updatedAt: now,
        })
        .where(
          and(
            inArray(liveActivityDelivery.id, expired),
            inArray(liveActivityDelivery.status, LIVE_DELIVERY_STATES),
          ),
        )
        .run();
    }
    return occupied.filter(live);
  });
}

export type ReplacementPlan = { activity: ActivityRow; deliveries: DeliveryRow[] }[];
export type ReplacedDelivery = { ending: ActivityRow; delivery: DeliveryRow };

/**
 * Collects what a `replace: true` start implicitly ends: the blocking
 * deliveries, grouped by activity, plus every live delivery of `alsoEnd`.
 * Only reads; {@link endReplaced} ends them.
 */
export async function planReplacement(
  blockers: BlockingDelivery[],
  alsoEnd?: ActivityRow,
): Promise<ReplacementPlan> {
  const byActivity = new Map<string, { activity: ActivityRow; deliveries: DeliveryRow[] }>();
  const seenDeliveries = new Set<string>();
  const add = (activity: ActivityRow, delivery?: DeliveryRow) => {
    const group = byActivity.get(activity.id) ?? { activity, deliveries: [] };
    byActivity.set(activity.id, group);
    if (delivery && !seenDeliveries.has(delivery.id)) {
      seenDeliveries.add(delivery.id);
      group.deliveries.push(delivery);
    }
  };
  for (const { activity, delivery } of blockers) add(activity, delivery);
  if (alsoEnd) {
    // Taking over a key ends the keyed activity everywhere: its live
    // deliveries on devices outside this start's targets are ended too, so
    // the key cannot stay held by a half-alive run.
    add(alsoEnd);
    const keyedDeliveries = await db
      .select()
      .from(liveActivityDelivery)
      .where(
        and(
          eq(liveActivityDelivery.activityId, alsoEnd.id),
          inArray(liveActivityDelivery.status, ["pending", "accepted", "active"]),
        ),
      );
    for (const delivery of keyedDeliveries) add(alsoEnd, delivery);
  }
  return [...byActivity.values()];
}

/**
 * Implicitly ends the planned deliveries so a `replace: true` start can take
 * the device slot, and makes a blocking activity with no remaining live
 * deliveries terminal. Synchronous, so it runs in the start's admission
 * transaction and a refused start ends nothing. A delivery is released even
 * if its end push later fails, matching how a rejected explicit end still
 * frees the device; its update token is cleared so later operations on a
 * surviving multi-device activity cannot resurrect it. These ends are
 * intentionally unmetered and create no liveActivityOperation rows; only the
 * surrounding start counts. Returns the deliveries this call ended, for
 * {@link sendReplacementEnds} once the transaction commits.
 */
export function endReplaced(tx: Executor, plan: ReplacementPlan, now: Date): ReplacedDelivery[] {
  const ended: ReplacedDelivery[] = [];
  for (const { activity: planned, deliveries } of plan) {
    // The plan was read before the transaction; a concurrent update may have
    // advanced the sequence or a concurrent end made the activity terminal.
    const activity = tx.select().from(liveActivity).where(eq(liveActivity.id, planned.id)).get();
    if (!activity) continue;
    const live = ["starting", "active", "partial"].includes(activity.status);
    if (activity.status === "ended") {
      // The activity was explicitly ended between the plan and this transaction, so that end
      // owns these deliveries. Free the device without a replacement end: no new sequence, no
      // push, and the update token stays for that end's outcome or replay.
      if (deliveries.length > 0) {
        tx.update(liveActivityDelivery)
          .set({
            status: "ended",
            endedAt: sql`coalesce(${liveActivityDelivery.endedAt}, ${now.getTime()})`,
            updatedAt: now,
          })
          .where(
            and(
              inArray(
                liveActivityDelivery.id,
                deliveries.map((delivery) => delivery.id),
              ),
              inArray(liveActivityDelivery.status, LIVE_DELIVERY_STATES),
            ),
          )
          .run();
      }
      continue;
    }
    const ending: ActivityRow = {
      ...activity,
      sequence: activity.sequence + 1,
      apnsTimestamp: Math.max(Math.floor(now.getTime() / 1000), activity.apnsTimestamp + 1),
      dismissalAt: now,
    };
    if (deliveries.length > 0) {
      const released = tx
        .update(liveActivityDelivery)
        .set({
          status: "ended",
          lastEvent: "end",
          lastSequence: ending.sequence,
          // The previous event's outcome must not read as this end's until
          // sendReplacementEnds records it.
          lastApnsStatus: null,
          lastApnsReason: null,
          lastApnsId: null,
          lastAttemptAt: now,
          updatedAt: now,
          endedAt: now,
          updateTokenCiphertext: null,
          updateTokenUpdatedAt: null,
        })
        .where(
          and(
            inArray(
              liveActivityDelivery.id,
              deliveries.map((delivery) => delivery.id),
            ),
            inArray(liveActivityDelivery.status, ["pending", "accepted", "active"]),
          ),
        )
        .returning({ id: liveActivityDelivery.id })
        .all();
      const releasedIds = new Set(released.map((row) => row.id));
      for (const delivery of deliveries) {
        if (releasedIds.has(delivery.id)) ended.push({ ending, delivery });
      }
    }
    const remaining = tx
      .select({ value: count() })
      .from(liveActivityDelivery)
      .where(
        and(
          eq(liveActivityDelivery.activityId, activity.id),
          inArray(liveActivityDelivery.status, ["pending", "accepted", "active"]),
        ),
      )
      .get();
    if (live && (remaining?.value ?? 0) === 0) {
      const swapped = tx
        .update(liveActivity)
        .set({
          status: "ended",
          sequence: ending.sequence,
          apnsTimestamp: ending.apnsTimestamp,
          dismissalAt: now,
          updatedAt: now,
          endedAt: now,
        })
        .where(
          and(
            eq(liveActivity.id, activity.id),
            eq(liveActivity.sequence, activity.sequence),
            inArray(liveActivity.status, ["starting", "active", "partial"]),
          ),
        )
        .returning({ id: liveActivity.id })
        .all();
      if (swapped.length === 0) throw new ReplacementConflictError(activity);
    }
  }
  return ended;
}

/**
 * Thrown inside a start's transaction when a blocker it released could not be
 * ended, so the whole start rolls back instead of leaving that activity live
 * with no deliveries. Callers answer 409 `ACTIVE_ACTIVITY_CONFLICT`.
 */
export class ReplacementConflictError extends Error {
  constructor(readonly activity: ActivityRow) {
    super("A replaced Live Activity changed during the start");
    this.name = "ReplacementConflictError";
  }
}

/**
 * Sends each released delivery a silent end push with its activity's state and
 * immediate dismissal, and records the APNs outcome. The in-memory delivery
 * still carries the update token {@link endReplaced} cleared.
 */
export async function sendReplacementEnds(ended: ReplacedDelivery[], now: Date): Promise<void> {
  await Promise.all(
    ended.map(async ({ ending, delivery }) => {
      const { result } = await sendDeliveryEvent(ending, delivery, "end");
      // Only while this replacement's end still owns the delivery.
      await db
        .update(liveActivityDelivery)
        .set({
          lastApnsStatus: result.status || null,
          lastApnsReason: result.reason,
          lastApnsId: result.apnsId,
          lastAttemptAt: now,
        })
        .where(
          and(
            eq(liveActivityDelivery.id, delivery.id),
            eq(liveActivityDelivery.lastEvent, "end"),
            eq(liveActivityDelivery.lastSequence, ending.sequence),
          ),
        );
    }),
  );
}

/**
 * Returns the requester's live activity holding the given key, if any. Stale
 * rows past their expiry are lazily expired first, which also releases the
 * partial unique key index so the key becomes reusable.
 */
export async function liveKeyedActivity(
  requester: ActivityRequester,
  key: string,
): Promise<ActivityRow | undefined> {
  const [row] = await db
    .select()
    .from(liveActivity)
    .where(
      and(
        requester.requesterTokenId !== undefined
          ? eq(liveActivity.requesterTokenId, requester.requesterTokenId)
          : eq(liveActivity.requesterServiceId, requester.requesterServiceId),
        eq(liveActivity.key, key),
        inArray(liveActivity.status, ["starting", "active", "partial"]),
      ),
    )
    .limit(1);
  if (!row) return undefined;
  const fresh = await expireLiveActivity(row);
  return ["starting", "active", "partial"].includes(fresh.status) ? fresh : undefined;
}

/** Records the outcome of one Live Activity operation without touching task content. */
export function trackActivityOutcome(
  name: Extract<
    AnalyticsEventName,
    "live_activity_started" | "live_activity_updated" | "live_activity_ended"
  >,
  userId: string,
  targets: number,
  result: { accepted: number; failed: number; errors: string[] },
  serviceId?: string,
): void {
  const outcome =
    result.accepted > 0
      ? result.failed > 0
        ? "partial"
        : "accepted"
      : targets === 0
        ? "no_devices"
        : failureBucket(result.errors[0]);
  track({
    name,
    userId,
    serviceId,
    outcome,
    value: result.accepted,
    metadata: { failed: result.failed, targets },
  });
  if (result.accepted > 0) {
    track({
      name: "notification_sent",
      userId,
      serviceId,
      outcome: "live_activity",
      value: result.accepted,
    });
    return;
  }
  track({
    name: "live_activity_failed",
    userId,
    serviceId,
    outcome,
    metadata: { event: name.replace("live_activity_", ""), targets },
  });
}

function liveDeliveries(tx: Executor, activityId: string): DeliveryRow[] {
  return tx
    .select()
    .from(liveActivityDelivery)
    .where(
      and(
        eq(liveActivityDelivery.activityId, activityId),
        inArray(liveActivityDelivery.status, LIVE_DELIVERY_STATES),
      ),
    )
    .all();
}

export type AdmittedMutation =
  /** A twin holding the same Idempotency-Key got there first, or the insert raced it. */
  | { raced: unknown }
  | { refused: RateWindow }
  /** Undefined when the sequence compare-and-swap lost. */
  | { row: undefined }
  | { row: ActivityRow; deliveries: DeliveryRow[] };

/**
 * Applies an update or end in one synchronous transaction: a raced twin with
 * the same Idempotency-Key replays instead of being refused, then the rate
 * windows admit the operation, then the activity sequence is compared and
 * swapped and the counted operation row recorded. A refused or conflicting
 * mutation changes nothing and sends nothing.
 */
export function admitLiveActivityMutation(input: {
  current: ActivityRow;
  set: Omit<Partial<typeof liveActivity.$inferInsert>, "sequence">;
  operation: {
    id: string;
    event: "update" | "end";
    props: LiveActivityProps;
    idempotencyKey: string | null;
    requestHash: string | null;
    createdAt: Date;
  };
  requester: ActivityRequester;
  admit: RateAdmission;
}): AdmittedMutation {
  const { current, operation, requester } = input;
  const requesterMatch =
    requester.requesterTokenId !== undefined
      ? eq(liveActivityOperation.requesterTokenId, requester.requesterTokenId)
      : eq(liveActivityOperation.requesterServiceId, requester.requesterServiceId);
  try {
    return db.transaction((tx): AdmittedMutation => {
      if (operation.idempotencyKey) {
        const twin = tx
          .select({ id: liveActivityOperation.id })
          .from(liveActivityOperation)
          .where(
            and(requesterMatch, eq(liveActivityOperation.idempotencyKey, operation.idempotencyKey)),
          )
          .get();
        if (twin) return { raced: null };
      }
      const refused = input.admit(tx);
      if (refused) return { refused };
      const row = tx
        .update(liveActivity)
        .set({ ...input.set, sequence: current.sequence + 1 })
        .where(
          and(
            eq(liveActivity.id, current.id),
            eq(liveActivity.sequence, current.sequence),
            inArray(liveActivity.status, ["starting", "active", "partial"]),
          ),
        )
        .returning()
        .get();
      if (!row) return { row: undefined };
      tx.insert(liveActivityOperation)
        .values({ ...operation, ...requester, activityId: row.id, sequence: row.sequence })
        .run();
      return { row, deliveries: liveDeliveries(tx, row.id) };
    });
  } catch (error) {
    return { raced: error };
  }
}

async function operationReplay(
  tokenId: string,
  key: string | undefined,
  requestHash: string,
): Promise<
  | { conflict: true }
  | { conflict: false; operation: typeof liveActivityOperation.$inferSelect; row: ActivityRow }
  | undefined
> {
  if (!key) return undefined;
  const [operation] = await db
    .select()
    .from(liveActivityOperation)
    .where(
      and(
        eq(liveActivityOperation.requesterTokenId, tokenId),
        eq(liveActivityOperation.idempotencyKey, key),
      ),
    )
    .limit(1);
  if (!operation) return undefined;
  if (operation.requestHash !== requestHash) return { conflict: true };
  const replay = await replayOperationResult(operation);
  return replay ? ({ conflict: false, ...replay } as const) : undefined;
}

export const activitiesAgentRoute = new Hono<AgentEnv>()
  .use("*", requireApiToken)
  .get("/", requireScopes("activities:read"), async (c) => {
    const requested = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 100) : 50;
    const rows = await db
      .select()
      .from(liveActivity)
      .where(
        and(
          eq(liveActivity.requesterTokenId, c.get("apiToken").id),
          isNull(liveActivity.interactionId),
        ),
      )
      .orderBy(desc(liveActivity.createdAt))
      .limit(limit);
    return c.json({
      activities: await Promise.all(rows.map(expireLiveActivity)).then((items) =>
        items.map(toLiveActivityDto),
      ),
    });
  })
  .post("/", requireScopes("activities:write"), async (c) => {
    const token = c.get("apiToken");
    const parsed = liveActivityStartSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid Live Activity", issues: parsed.error.issues }, 400);
    }
    const key = idempotencyKey(c.req.header("Idempotency-Key"));
    if (key === null) {
      return c.json({ error: "Idempotency-Key must contain between 1 and 200 characters" }, 400);
    }
    const requestHash = hash(parsed.data);
    if (key) {
      const [existing] = await db
        .select()
        .from(liveActivity)
        .where(
          and(eq(liveActivity.requesterTokenId, token.id), eq(liveActivity.idempotencyKey, key)),
        )
        .limit(1);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return c.json(
            { error: "Idempotency-Key was already used with a different payload" },
            409,
          );
        }
        return idempotentStartResponse(c, await expireLiveActivity(existing));
      }
    }

    const [owner] = await db
      .select()
      .from(userTable)
      .where(eq(userTable.id, token.userId))
      .limit(1);
    if (!owner) return c.json({ error: "Account not found" }, 404);
    const billing = await getBilling(owner, true);
    if (parsed.data.deviceIds && !billing.features.deviceRouting) {
      return c.json({ error: "Device routing is unavailable" }, 402);
    }
    // With an Idempotency-Key, a raced twin may already hold the capacity; the
    // admission transaction replays it first, so skip the early check.
    const limited = key ? null : agentRateLimit(token, billing.limits);
    if (limited) {
      c.header("Retry-After", "60");
      return c.json(limited, 429);
    }
    if (!(await checkNotificationAllowance(token.userId))) {
      return c.json({ error: "Monthly notification limit reached" }, 429);
    }

    let targets = await db
      .select()
      .from(device)
      .where(
        and(
          eq(device.userId, token.userId),
          eq(device.active, true),
          eq(device.platform, "ios"),
          ...(parsed.data.deviceIds ? [inArray(device.id, parsed.data.deviceIds)] : []),
        ),
      )
      .orderBy(desc(device.lastSeenAt));
    if (parsed.data.deviceIds && targets.length !== parsed.data.deviceIds.length) {
      return c.json({ error: "Invalid device selection" }, 400);
    }
    if (!parsed.data.deviceIds && billing.limits.devices !== null) {
      targets = targets.slice(0, billing.limits.devices);
    }
    targets = targets.filter(
      (target) =>
        target.liveActivityPushToStartTokenCiphertext &&
        target.liveActivitySchemaVersion === LIVE_ACTIVITY_SCHEMA_VERSION &&
        (target.liveActivityTokenEnvironment === "sandbox" ||
          target.liveActivityTokenEnvironment === "production"),
    );

    const now = new Date();
    const blockers = await findBlockingDeliveries(
      targets.map((target) => target.id),
      now,
    );
    const firstBlocker = blockers[0];
    const keyed =
      parsed.data.key && (!firstBlocker || parsed.data.replace)
        ? await liveKeyedActivity({ requesterTokenId: token.id }, parsed.data.key)
        : undefined;
    const replacement =
      parsed.data.replace && (firstBlocker || keyed) ? await planReplacement(blockers, keyed) : [];

    const apnsTimestamp = Math.floor(now.getTime() / 1000);
    const activityId = newId("act");
    const props: LiveActivityProps = {
      schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
      activityId,
      title: parsed.data.title,
      status: parsed.data.status,
      ...(parsed.data.detail ? { detail: parsed.data.detail } : {}),
      ...(parsed.data.progress !== undefined ? { progress: parsed.data.progress } : {}),
      updatedAt: now.toISOString(),
      symbol: parsed.data.symbol,
      privacyMode: parsed.data.privacyMode,
      accentColor: parsed.data.accentColor,
      style: parsed.data.style,
    };
    const values: typeof liveActivity.$inferInsert = {
      id: activityId,
      userId: token.userId,
      requesterTokenId: token.id,
      key: parsed.data.key ?? null,
      schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
      props,
      status: "starting",
      sequence: 0,
      apnsTimestamp,
      idempotencyKey: key ?? null,
      requestHash: key ? requestHash : null,
      expiresAt: new Date(now.getTime() + parsed.data.expiresInSeconds * 1000),
      staleAt: new Date(
        Math.min(
          now.getTime() + parsed.data.staleAfterSeconds * 1000,
          now.getTime() + parsed.data.expiresInSeconds * 1000,
        ),
      ),
      createdAt: now,
      updatedAt: now,
    };
    const operationId = newId("lao");
    let created:
      | { existing: ActivityRow }
      | { blocker: ActivityRow }
      | { refused: RateWindow }
      | { row: ActivityRow; deliveries: DeliveryRow[]; ended: ReplacedDelivery[] };
    try {
      // Synchronous, so concurrent starts cannot all pass the agent windows,
      // and a refused start ends no blocking activity and sends nothing.
      created = db.transaction((tx) => {
        if (key) {
          const existing = tx
            .select()
            .from(liveActivity)
            .where(
              and(
                eq(liveActivity.requesterTokenId, token.id),
                eq(liveActivity.idempotencyKey, key),
              ),
            )
            .get();
          if (existing) return { existing };
        }
        // A twin may have taken the slot since the first lookup. Its scoped
        // idempotency check above takes precedence over either occupancy conflict.
        const blocker = firstBlocker?.activity ?? keyed;
        if (blocker && !parsed.data.replace) return { blocker };
        const refused = agentWindowLimit(tx, token, billing.limits);
        if (refused) return { refused };
        const ended = endReplaced(tx, replacement, now);
        const row = tx.insert(liveActivity).values(values).returning().get();
        tx.insert(liveActivityOperation)
          .values({
            id: operationId,
            activityId,
            requesterTokenId: token.id,
            event: "start",
            props,
            sequence: row.sequence,
            idempotencyKey: key ?? null,
            requestHash: key ? requestHash : null,
            createdAt: now,
          })
          .run();
        const deliveries =
          targets.length === 0
            ? []
            : tx
                .insert(liveActivityDelivery)
                .values(
                  targets.map((target) => ({
                    id: newId("lad"),
                    activityId,
                    deviceId: target.id,
                    status: "pending",
                    environment: target.liveActivityTokenEnvironment as "sandbox" | "production",
                    schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
                    createdAt: now,
                    updatedAt: now,
                  })),
                )
                .returning()
                .all();
        return { row, deliveries, ended };
      });
    } catch (error) {
      if (key) {
        const [existing] = await db
          .select()
          .from(liveActivity)
          .where(
            and(eq(liveActivity.requesterTokenId, token.id), eq(liveActivity.idempotencyKey, key)),
          )
          .limit(1);
        if (existing?.requestHash === requestHash) {
          return idempotentStartResponse(c, existing);
        }
        if (existing) {
          return c.json(
            { error: "Idempotency-Key was already used with a different payload" },
            409,
          );
        }
      }
      if (error instanceof ReplacementConflictError) {
        return c.json(
          {
            error: "A replaced Live Activity changed during the start; retry",
            code: "ACTIVE_ACTIVITY_CONFLICT",
            activityId: error.activity.id,
            ownedByRequester: error.activity.requesterTokenId === token.id,
            recovery: "wait_or_explicitly_replace",
          },
          409,
        );
      }
      const raced = await findBlockingDeliveries(
        targets.map((target) => target.id),
        new Date(),
      );
      const racedBlocker = raced[0];
      if (racedBlocker) {
        return c.json(
          {
            error: "A Live Activity is already active on a target device",
            code: "ACTIVE_ACTIVITY_CONFLICT",
            activityId: racedBlocker.activity.id,
            ownedByRequester: racedBlocker.activity.requesterTokenId === token.id,
            recovery: "wait_or_explicitly_replace",
          },
          409,
        );
      }
      const racedKeyed = parsed.data.key
        ? await liveKeyedActivity({ requesterTokenId: token.id }, parsed.data.key)
        : undefined;
      if (racedKeyed) {
        return c.json(
          {
            error: "A Live Activity with this key is still active",
            code: "ACTIVE_ACTIVITY_CONFLICT",
            activityId: racedKeyed.id,
            ownedByRequester: racedKeyed.requesterTokenId === token.id,
            recovery: "wait_or_explicitly_replace",
          },
          409,
        );
      }
      throw error;
    }
    if ("existing" in created) {
      const { existing } = created;
      if (existing.requestHash !== requestHash) {
        return c.json({ error: "Idempotency-Key was already used with a different payload" }, 409);
      }
      return idempotentStartResponse(c, await expireLiveActivity(existing));
    }
    if ("blocker" in created) {
      const { blocker } = created;
      return c.json(
        {
          error: firstBlocker
            ? "A Live Activity is already active on a target device"
            : "A Live Activity with this key is still active",
          code: "ACTIVE_ACTIVITY_CONFLICT",
          activityId: blocker.id,
          ownedByRequester: blocker.requesterTokenId === token.id,
          recovery: "wait_or_explicitly_replace",
        },
        409,
      );
    }
    if ("refused" in created) {
      c.header("Retry-After", "60");
      return c.json({ error: RATE_LIMIT_ERRORS[created.refused], retryAfterSeconds: 60 }, 429);
    }
    const { deliveries } = created;
    const { row, result } = await dispatchLiveActivityStart(
      created.row,
      created.deliveries,
      operationId,
      { requesterTokenId: token.id },
      created.ended,
      now,
    );
    trackActivityOutcome("live_activity_started", token.userId, deliveries.length, result);
    if (result.accepted > 0) await trackNotification(token.userId, operationId);
    return c.json<LiveActivityMutationResponse>(
      {
        activity: toLiveActivityDto(row),
        accepted: result.accepted,
        failed: result.failed,
        ...(parsed.data.replace ? { replaced: replacement.length } : {}),
        ...(result.accepted === 0
          ? {
              message:
                result.errors.join("; ") ||
                "No Live Activity-capable iOS devices are registered for this account.",
            }
          : {}),
      },
      201,
    );
  })
  .get("/:identifier", requireScopes("activities:read"), async (c) => {
    const row = await ownedActivity(c.get("apiToken").id, c.req.param("identifier"));
    if (!row) return c.json({ error: "Live Activity not found" }, 404);
    return c.json({ activity: toLiveActivityDto(row) });
  })
  .patch("/:identifier", requireScopes("activities:write"), async (c) => {
    const token = c.get("apiToken");
    const body = await c.req.json().catch(() => null);
    const parsed = liveActivityUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        invalidLiveActivityBody(
          "Invalid Live Activity update",
          parsed.error.issues,
          body,
          LIVE_ACTIVITY_UPDATE_FIELDS,
        ),
        400,
      );
    }
    const key = idempotencyKey(c.req.header("Idempotency-Key"));
    if (key === null) return c.json({ error: "Invalid Idempotency-Key" }, 400);
    const requestHash = hash({ activity: c.req.param("identifier"), ...parsed.data });
    const replay = await operationReplay(token.id, key, requestHash);
    if (replay?.conflict) {
      return c.json({ error: "Idempotency-Key was already used with a different payload" }, 409);
    }
    if (replay && !replay.conflict) {
      return c.json<LiveActivityMutationResponse>(idempotentMutationResponse(replay));
    }
    const current = await ownedActivity(token.id, c.req.param("identifier"));
    if (!current) return c.json({ error: "Live Activity not found" }, 404);
    if (!["starting", "active", "partial"].includes(current.status)) {
      return c.json(terminalLiveActivityConflict(current), 409);
    }
    if (parsed.data.ifSequence !== undefined && parsed.data.ifSequence !== current.sequence) {
      return c.json({ error: "Sequence conflict", activity: toLiveActivityDto(current) }, 409);
    }
    const [owner] = await db
      .select()
      .from(userTable)
      .where(eq(userTable.id, token.userId))
      .limit(1);
    if (!owner) return c.json({ error: "Account not found" }, 404);
    const { limits } = await getBilling(owner, true);
    // A raced Idempotency-Key twin replays in the admission transaction instead.
    const limited = key ? null : agentRateLimit(token, limits);
    if (limited) {
      c.header("Retry-After", "60");
      return c.json(limited, 429);
    }
    if (!(await checkNotificationAllowance(token.userId))) {
      return c.json({ error: "Monthly notification limit reached" }, 429);
    }
    const now = new Date();
    const apnsTimestamp = Math.max(Math.floor(now.getTime() / 1000), current.apnsTimestamp + 1);
    const previous = liveActivityPropsSchema.parse(current.props);
    const nextProps: Record<string, unknown> = {
      ...previous,
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
      ...(parsed.data.detail !== null && parsed.data.detail !== undefined
        ? { detail: parsed.data.detail }
        : {}),
      ...(parsed.data.progress !== null && parsed.data.progress !== undefined
        ? { progress: parsed.data.progress }
        : {}),
      ...(parsed.data.symbol !== undefined ? { symbol: parsed.data.symbol } : {}),
      ...(parsed.data.privacyMode !== undefined ? { privacyMode: parsed.data.privacyMode } : {}),
      ...(parsed.data.accentColor !== undefined ? { accentColor: parsed.data.accentColor } : {}),
      ...(parsed.data.style !== undefined ? { style: parsed.data.style } : {}),
      updatedAt: now.toISOString(),
    };
    if (parsed.data.detail === null) delete nextProps.detail;
    if (parsed.data.progress === null) delete nextProps.progress;
    const props = liveActivityPropsSchema.parse(nextProps);
    const staleAfterSeconds =
      parsed.data.staleAfterSeconds ??
      (current.staleAt
        ? Math.max(0, Math.round((current.staleAt.getTime() - current.updatedAt.getTime()) / 1000))
        : LIVE_ACTIVITY_DEFAULT_STALE_AFTER_SECONDS);
    const staleAt = new Date(
      Math.min(now.getTime() + staleAfterSeconds * 1000, current.expiresAt.getTime()),
    );
    const operationId = newId("lao");
    const mutation = admitLiveActivityMutation({
      current,
      set: { props, apnsTimestamp, updatedAt: now, staleAt },
      operation: {
        id: operationId,
        event: "update",
        props,
        idempotencyKey: key ?? null,
        requestHash: key ? requestHash : null,
        createdAt: now,
      },
      requester: { requesterTokenId: token.id },
      admit: agentAdmission(token, limits),
    });
    if ("raced" in mutation) {
      const raced = await operationReplay(token.id, key, requestHash);
      if (raced?.conflict) {
        return c.json({ error: "Idempotency-Key was already used with a different payload" }, 409);
      }
      if (raced) return c.json<LiveActivityMutationResponse>(idempotentMutationResponse(raced));
      if (mutation.raced) throw mutation.raced;
      return c.json({ error: "Sequence conflict" }, 409);
    }
    if ("refused" in mutation) {
      c.header("Retry-After", "60");
      return c.json({ error: RATE_LIMIT_ERRORS[mutation.refused], retryAfterSeconds: 60 }, 429);
    }
    const { row } = mutation;
    if (!row) return c.json({ error: "Sequence conflict" }, 409);
    const deliveries = mutation.deliveries;
    const result = await dispatchLiveActivity(row, deliveries, operationId, "update", {
      requesterTokenId: token.id,
    });
    trackActivityOutcome("live_activity_updated", token.userId, deliveries.length, result);
    const updated = recordActivityDispatch(row, "update", deliveries, result);
    await db
      .update(liveActivityOperation)
      .set({ acceptedCount: result.accepted, failedCount: result.failed })
      .where(eq(liveActivityOperation.id, operationId));
    if (result.accepted > 0) await trackNotification(token.userId, operationId);
    return c.json<LiveActivityMutationResponse>({
      activity: toLiveActivityDto(updated),
      accepted: result.accepted,
      failed: result.failed,
      ...(result.errors.length ? { message: result.errors.join("; ") } : {}),
      ...(result.updateTokenPending ? { updateTokenPending: true } : {}),
    });
  })
  .post("/:identifier/end", requireScopes("activities:write"), async (c) => {
    const token = c.get("apiToken");
    const body = await c.req.json().catch(() => ({}));
    const parsed = liveActivityEndSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        invalidLiveActivityBody(
          "Invalid Live Activity end",
          parsed.error.issues,
          body,
          LIVE_ACTIVITY_END_FIELDS,
        ),
        400,
      );
    }
    const key = idempotencyKey(c.req.header("Idempotency-Key"));
    if (key === null) return c.json({ error: "Invalid Idempotency-Key" }, 400);
    const requestHash = hash({ activity: c.req.param("identifier"), ...parsed.data });
    const replay = await operationReplay(token.id, key, requestHash);
    if (replay?.conflict) {
      return c.json({ error: "Idempotency-Key was already used with a different payload" }, 409);
    }
    if (replay && !replay.conflict) {
      return c.json<LiveActivityMutationResponse>(idempotentMutationResponse(replay));
    }
    const current = await ownedActivity(token.id, c.req.param("identifier"));
    if (!current) return c.json({ error: "Live Activity not found" }, 404);
    if (!["starting", "active", "partial"].includes(current.status)) {
      return c.json(terminalLiveActivityConflict(current), 409);
    }
    if (parsed.data.ifSequence !== undefined && parsed.data.ifSequence !== current.sequence) {
      return c.json({ error: "Sequence conflict", activity: toLiveActivityDto(current) }, 409);
    }
    const [owner] = await db
      .select()
      .from(userTable)
      .where(eq(userTable.id, token.userId))
      .limit(1);
    if (!owner) return c.json({ error: "Account not found" }, 404);
    const { limits } = await getBilling(owner, true);
    // A raced Idempotency-Key twin replays in the admission transaction instead.
    const limited = key ? null : agentRateLimit(token, limits);
    if (limited) {
      c.header("Retry-After", "60");
      return c.json(limited, 429);
    }
    // Ending intentionally bypasses the monthly allowance so an agent can always clear Lock Screen UI.
    const now = new Date();
    const apnsTimestamp = Math.max(Math.floor(now.getTime() / 1000), current.apnsTimestamp + 1);
    const previous = liveActivityPropsSchema.parse(current.props);
    const nextProps: Record<string, unknown> = {
      ...previous,
      status: parsed.data.status,
      symbol: parsed.data.symbol,
      ...(parsed.data.accentColor !== undefined ? { accentColor: parsed.data.accentColor } : {}),
      ...(parsed.data.detail !== null && parsed.data.detail !== undefined
        ? { detail: parsed.data.detail }
        : {}),
      ...(parsed.data.progress !== null && parsed.data.progress !== undefined
        ? { progress: parsed.data.progress }
        : {}),
      updatedAt: now.toISOString(),
    };
    if (parsed.data.detail === null) delete nextProps.detail;
    if (parsed.data.progress === null) delete nextProps.progress;
    const props = liveActivityPropsSchema.parse(nextProps);
    const operationId = newId("lao");
    const mutation = admitLiveActivityMutation({
      current,
      set: {
        props,
        status: "ended",
        apnsTimestamp,
        dismissalAt: new Date(now.getTime() + parsed.data.dismissAfterSeconds * 1000),
        updatedAt: now,
        endedAt: now,
      },
      operation: {
        id: operationId,
        event: "end",
        props,
        idempotencyKey: key ?? null,
        requestHash: key ? requestHash : null,
        createdAt: now,
      },
      requester: { requesterTokenId: token.id },
      admit: agentAdmission(token, limits),
    });
    if ("raced" in mutation) {
      const raced = await operationReplay(token.id, key, requestHash);
      if (raced?.conflict) {
        return c.json({ error: "Idempotency-Key was already used with a different payload" }, 409);
      }
      if (raced) return c.json<LiveActivityMutationResponse>(idempotentMutationResponse(raced));
      if (mutation.raced) throw mutation.raced;
      return c.json({ error: "Sequence conflict" }, 409);
    }
    if ("refused" in mutation) {
      c.header("Retry-After", "60");
      return c.json({ error: RATE_LIMIT_ERRORS[mutation.refused], retryAfterSeconds: 60 }, 429);
    }
    const { row } = mutation;
    if (!row) return c.json({ error: "Sequence conflict" }, 409);
    const deliveries = mutation.deliveries;
    const { updated, result } = await dispatchLiveActivityEnd(row, deliveries, operationId, {
      requesterTokenId: token.id,
    });
    trackActivityOutcome("live_activity_ended", token.userId, deliveries.length, result);
    if (result.accepted > 0) await trackNotification(token.userId, operationId);
    return c.json<LiveActivityMutationResponse>({
      activity: toLiveActivityDto(updated),
      accepted: result.accepted,
      failed: result.failed,
      ...(result.errors.length ? { message: result.errors.join("; ") } : {}),
      ...(result.updateTokenPending ? { updateTokenPending: true } : {}),
    });
  });

export const activitiesSessionRoute = new Hono<AuthedEnv>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const rows = await db
      .select({
        row: liveActivity,
        tokenName: apiToken.name,
        serviceName: service.title,
        serviceImageUrl: service.imageUrl,
      })
      .from(liveActivity)
      .leftJoin(apiToken, eq(liveActivity.requesterTokenId, apiToken.id))
      .leftJoin(service, eq(liveActivity.requesterServiceId, service.id))
      .where(
        and(
          eq(liveActivity.userId, c.get("user").id),
          inArray(liveActivity.status, ["starting", "active", "partial"]),
          isNull(liveActivity.interactionId),
        ),
      )
      .orderBy(desc(liveActivity.updatedAt))
      .limit(20);
    const activities = await Promise.all(
      rows.map(async ({ row, tokenName, serviceName, serviceImageUrl }) => ({
        ...toLiveActivityDto(await expireLiveActivity(row)),
        sourceName:
          serviceName ??
          tokenName ??
          (typeof row.props.title === "string" ? row.props.title : "SHark"),
        sourceImageUrl: serviceImageUrl,
      })),
    );
    return c.json({
      activities: activities.filter((item) =>
        ["starting", "active", "partial"].includes(item.status),
      ),
    });
  });
