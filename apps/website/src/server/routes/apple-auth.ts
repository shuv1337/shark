import { randomBytes } from "node:crypto";
import { appleDeleteAccountSchema, appleNativeTokenExchangeSchema } from "@hark/contracts";
import { and, eq, gt } from "drizzle-orm";
import { Hono } from "hono";
import { errors } from "jose";
import { auth } from "../auth";
import { db } from "../db";
import { account, appleNativeGrant, verification } from "../db/schema";
import { env } from "../env";
import {
  AppleOAuthError,
  appleAuthConfig,
  exchangeAppleAuthorizationCode,
  verifyAppleIdentityToken,
} from "../lib/apple";
import { errorClass } from "../lib/error-class";
import { newId } from "../lib/id";
import { encryptAppleRefreshToken, hashAppleAuthorizationCode } from "../lib/token";
import { type AuthedEnv, requireAuth } from "../middleware";

function linkedAppleAccount(userId: string, subject: string) {
  return db
    .select({ id: account.id })
    .from(account)
    .where(
      and(
        eq(account.userId, userId),
        eq(account.providerId, "apple"),
        eq(account.accountId, subject),
      ),
    )
    .get();
}

export const appleAuthRoute = new Hono<AuthedEnv>()
  .use("*", requireAuth)
  .post("/delete-challenge", async (c) => {
    const sessionId = c.get("sessionId");
    if (!sessionId) return c.json({ error: "Unauthorized" }, 401);
    const id = `apple-delete:${sessionId}`;
    const nonce = randomBytes(32).toString("hex");
    const now = new Date();
    const challenge = {
      value: nonce,
      expiresAt: new Date(now.getTime() + 5 * 60_000),
      updatedAt: now,
    };
    await db
      .insert(verification)
      .values({ id, identifier: id, createdAt: now, ...challenge })
      .onConflictDoUpdate({ target: verification.id, set: challenge });
    return c.json({ nonce });
  })
  .post("/delete-account", async (c) => {
    const sessionId = c.get("sessionId");
    if (!sessionId) return c.json({ error: "Unauthorized" }, 401);
    const parsed = appleDeleteAccountSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid deletion request" }, 400);
    const { nonce, identityToken } = parsed.data;
    const userId = c.get("user").id;
    const claimed = db
      .delete(verification)
      .where(
        and(
          eq(verification.id, `apple-delete:${sessionId}`),
          eq(verification.value, nonce),
          gt(verification.expiresAt, new Date()),
        ),
      )
      .run();
    if (!claimed.changes) return c.json({ error: "Request a new deletion challenge" }, 403);

    let subject: string | null;
    try {
      subject = await verifyAppleIdentityToken(identityToken, env.APPLE_SIGN_IN_BUNDLE_ID, {
        deletionNonce: nonce,
      });
    } catch (error) {
      const invalidProof =
        error instanceof AppleOAuthError ||
        error instanceof errors.JWTClaimValidationFailed ||
        error instanceof errors.JWTExpired ||
        error instanceof errors.JWTInvalid ||
        error instanceof errors.JWSInvalid ||
        error instanceof errors.JWSSignatureVerificationFailed ||
        error instanceof errors.JOSEAlgNotAllowed ||
        error instanceof errors.JOSENotSupported ||
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWKSMultipleMatchingKeys;
      if (!invalidProof) {
        return c.json({ error: "Apple identity verification is temporarily unavailable" }, 502);
      }
      subject = null;
    }
    if (!subject || !linkedAppleAccount(userId, subject)) {
      return c.json({ error: "Sign in with the Apple Account linked to SHark" }, 403);
    }

    try {
      const token = randomBytes(32).toString("hex");
      const { internalAdapter } = await auth.$context;
      await internalAdapter.createVerificationValue({
        identifier: `delete-account-${token}`,
        value: userId,
        expiresAt: new Date(Date.now() + 60_000),
      });
      return await auth.api.deleteUserCallback({
        headers: c.req.raw.headers,
        query: { token },
        asResponse: true,
      });
    } catch {
      return c.json({ error: "SHark account deletion could not be completed" }, 502);
    }
  })
  .post("/native-token", async (c) => {
    const parsed = appleNativeTokenExchangeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Apple token exchange request" }, 400);

    const user = c.get("user");
    const codeHash = hashAppleAuthorizationCode(parsed.data.authorizationCode);
    const replay = await db
      .select({ id: appleNativeGrant.id })
      .from(appleNativeGrant)
      .where(eq(appleNativeGrant.authorizationCodeHash, codeHash))
      .limit(1);
    if (replay.length > 0)
      return c.json({ error: "Apple authorization code was already used" }, 409);

    try {
      const subject = await verifyAppleIdentityToken(
        parsed.data.identityToken,
        env.APPLE_SIGN_IN_BUNDLE_ID,
      );
      if (!linkedAppleAccount(user.id, subject)) {
        return c.json({ error: "Apple identity does not match the signed-in account" }, 403);
      }

      const tokens = await exchangeAppleAuthorizationCode(
        parsed.data.authorizationCode,
        env.APPLE_SIGN_IN_BUNDLE_ID,
        subject,
        appleAuthConfig(),
      );
      const now = new Date();
      await db
        .insert(appleNativeGrant)
        .values({
          id: newId("apg"),
          userId: user.id,
          appleSubject: subject,
          clientId: env.APPLE_SIGN_IN_BUNDLE_ID,
          refreshTokenCiphertext: encryptAppleRefreshToken(tokens.refreshToken),
          authorizationCodeHash: codeHash,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: appleNativeGrant.userId,
          set: {
            appleSubject: subject,
            clientId: env.APPLE_SIGN_IN_BUNDLE_ID,
            refreshTokenCiphertext: encryptAppleRefreshToken(tokens.refreshToken),
            authorizationCodeHash: codeHash,
            updatedAt: now,
          },
        });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof AppleOAuthError && error.code === "invalid_grant") {
        return c.json({ error: "Apple authorization code is expired or already used" }, 409);
      }
      console.error("[apple-auth] Native authorization-code exchange failed", errorClass(error));
      return c.json({ error: "Could not secure the Apple authorization" }, 502);
    }
  });
