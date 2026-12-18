import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { auditLogs, authTokens, users } from "@printflow/db";
import { env } from "../config/env.ts";
import {
  generateOpaqueToken,
  hashPassword,
  sha256,
  signAccessToken,
  signGuestCookie,
  verifyPassword,
} from "../lib/crypto.ts";
import { sendEmail } from "../lib/mailer.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(128),
  role: z.enum(["CUSTOMER", "SHOPKEEPER"]).default("CUSTOMER"),
});

const loginSchema = z.object({
  email: z.string().trim().email().transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(128),
});

const forgotSchema = z.object({
  email: z.string().trim().email().transform((e) => e.toLowerCase()),
});

const resetSchema = z.object({
  token: z.string().min(32).max(128),
  newPassword: z.string().min(8).max(128),
});

const REFRESH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 15 * 60 * 1000;

function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

function authRateLimit(maxInProd: number) {
  return {
    rateLimit: {
      max: env.NODE_ENV === "test" ? 1000 : maxInProd,
      timeWindow: "1 minute",
    },
  };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // POST /auth/register (strict 5/min rate limit + 23505 concurrent signup guard)
  app.post("/auth/register", { config: authRateLimit(5) }, async (req, reply) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid input", details: parsed.error.flatten() });
    }
    const { name, email, password, role } = parsed.data;
    const passwordHash = await hashPassword(password);

    let created;
    try {
      [created] = await app.db
        .insert(users)
        .values({ name, email, passwordHash, role, isGuest: false })
        .returning({
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
          isGuest: users.isGuest,
        });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        return reply.code(409).send({ error: "An account with this email already exists" });
      }
      throw err;
    }

    const refreshRaw = generateOpaqueToken(32);
    await app.db.insert(authTokens).values({
      userId: created.id,
      tokenHash: sha256(refreshRaw),
      purpose: "REFRESH",
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    });

    const accessToken = await signAccessToken({
      userId: created.id,
      role: created.role,
      isGuest: false,
    });

    reply.setCookie("pf_refresh", refreshRaw, cookieOptions(REFRESH_TTL_MS / 1000));
    return reply.code(201).send({ user: created, accessToken });
  });

  // POST /auth/login (strict 10/min rate limit)
  app.post("/auth/login", { config: authRateLimit(10) }, async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid credentials" });
    }
    const { email, password } = parsed.data;

    const user = await app.db.query.users.findFirst({ where: eq(users.email, email) });
    if (!user || !user.passwordHash || !user.isActive) {
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    const refreshRaw = generateOpaqueToken(32);
    await app.db.insert(authTokens).values({
      userId: user.id,
      tokenHash: sha256(refreshRaw),
      purpose: "REFRESH",
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    });

    const accessToken = await signAccessToken({
      userId: user.id,
      role: user.role,
      isGuest: false,
    });

    reply.setCookie("pf_refresh", refreshRaw, cookieOptions(REFRESH_TTL_MS / 1000));
    return reply.send({
      user: { id: user.id, name: user.name, email: user.email, role: user.role, isGuest: user.isGuest },
      accessToken,
    });
  });

  // POST /auth/guest (Signed HttpOnly cookie for frictionless QR walk-ins)
  app.post("/auth/guest", async (_req, reply) => {
    const [guest] = await app.db
      .insert(users)
      .values({ role: "CUSTOMER", isGuest: true })
      .returning({ id: users.id, role: users.role, isGuest: users.isGuest });

    const signedCookie = await signGuestCookie(guest.id);
    reply.setCookie("pf_guest", signedCookie, cookieOptions(7 * 24 * 60 * 60));
    return reply.code(201).send({ user: guest });
  });

  // POST /auth/refresh (Single-use rotation + full session-family revocation on replay theft)
  app.post("/auth/refresh", async (req, reply) => {
    const raw = req.cookies.pf_refresh;
    if (!raw) {
      return reply.code(401).send({ error: "Missing refresh token" });
    }

    const tokenHash = sha256(raw);
    const now = new Date();

    const rotated = await app.db.transaction(async (tx) => {
      const [consumed] = await tx
        .update(authTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.purpose, "REFRESH"),
            isNull(authTokens.usedAt),
            gt(authTokens.expiresAt, now),
          ),
        )
        .returning({ userId: authTokens.userId });

      if (!consumed) {
        // Check if this was a REPLAY of an already-used refresh token (cookie theft indicator)
        const existing = await tx.query.authTokens.findFirst({
          where: and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.purpose, "REFRESH")),
          columns: { userId: true, usedAt: true },
        });
        if (existing?.usedAt) {
          await tx
            .update(authTokens)
            .set({ usedAt: now })
            .where(
              and(
                eq(authTokens.userId, existing.userId),
                eq(authTokens.purpose, "REFRESH"),
                isNull(authTokens.usedAt),
              ),
            );
          await tx.insert(auditLogs).values({
            actorId: existing.userId,
            action: "REFRESH_TOKEN_REPLAY_DETECTED",
            targetType: "USER",
            targetId: existing.userId,
            ipAddress: req.ip,
          });
        }
        return null;
      }

      const user = await tx.query.users.findFirst({ where: eq(users.id, consumed.userId) });
      if (!user || !user.isActive) return null;

      const nextRaw = generateOpaqueToken(32);
      await tx.insert(authTokens).values({
        userId: user.id,
        tokenHash: sha256(nextRaw),
        purpose: "REFRESH",
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      });

      return { user, nextRaw };
    });

    if (!rotated) {
      reply.clearCookie("pf_refresh", { path: "/" });
      return reply.code(401).send({ error: "Invalid or expired refresh token" });
    }

    const accessToken = await signAccessToken({
      userId: rotated.user.id,
      role: rotated.user.role,
      isGuest: rotated.user.isGuest,
    });

    reply.setCookie("pf_refresh", rotated.nextRaw, cookieOptions(REFRESH_TTL_MS / 1000));
    return reply.send({ accessToken });
  });

  // POST /auth/logout
  app.post("/auth/logout", async (req, reply) => {
    const raw = req.cookies.pf_refresh;
    if (raw) {
      await app.db
        .update(authTokens)
        .set({ usedAt: new Date() })
        .where(and(eq(authTokens.tokenHash, sha256(raw)), isNull(authTokens.usedAt)));
    }
    reply.clearCookie("pf_refresh", { path: "/" });
    reply.clearCookie("pf_guest", { path: "/" });
    return reply.send({ ok: true });
  });

  // POST /auth/forgot-password (5/min limit + invalidates prior unused reset tokens)
  app.post("/auth/forgot-password", { config: authRateLimit(5) }, async (req, reply) => {
    const parsed = forgotSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Valid email required" });
    }

    const user = await app.db.query.users.findFirst({ where: eq(users.email, parsed.data.email) });
    if (user && user.isActive && !user.isGuest) {
      const rawToken = generateOpaqueToken(32);
      const now = new Date();

      await app.db.transaction(async (tx) => {
        await tx
          .update(authTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(authTokens.userId, user.id),
              eq(authTokens.purpose, "PASSWORD_RESET"),
              isNull(authTokens.usedAt),
            ),
          );

        await tx.insert(authTokens).values({
          userId: user.id,
          tokenHash: sha256(rawToken),
          purpose: "PASSWORD_RESET",
          expiresAt: new Date(Date.now() + RESET_TTL_MS),
        });
      });

      const resetUrl = `${env.APP_URL}/reset-password?token=${rawToken}`;
      await sendEmail({
        to: parsed.data.email,
        subject: "Reset your PrintFlow password",
        html: `<p>Click to reset your password (valid for 15 minutes): <a href="${resetUrl}">Reset Password</a></p>`,
      });
    }

    return reply.send({ message: "If that email is registered, a reset link has been sent." });
  });

  // POST /auth/reset-password (5/min limit + Bug 04 atomic single-use lock + revokes all sessions)
  app.post("/auth/reset-password", { config: authRateLimit(5) }, async (req, reply) => {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid token or password (min 8 chars)" });
    }

    const tokenHash = sha256(parsed.data.token);
    const now = new Date();
    const newHash = await hashPassword(parsed.data.newPassword);

    const resetUserId = await app.db.transaction(async (tx) => {
      const [consumed] = await tx
        .update(authTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.purpose, "PASSWORD_RESET"),
            isNull(authTokens.usedAt),
            gt(authTokens.expiresAt, now),
          ),
        )
        .returning({ userId: authTokens.userId });

      if (!consumed) return null;

      await tx
        .update(users)
        .set({ passwordHash: newHash, updatedAt: now })
        .where(eq(users.id, consumed.userId));

      await tx
        .update(authTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(authTokens.userId, consumed.userId),
            eq(authTokens.purpose, "REFRESH"),
            isNull(authTokens.usedAt),
          ),
        );

      await tx.insert(auditLogs).values({
        actorId: consumed.userId,
        action: "PASSWORD_RESET_COMPLETED",
        targetType: "USER",
        targetId: consumed.userId,
        ipAddress: req.ip,
      });

      return consumed.userId;
    });

    if (!resetUserId) {
      return reply.code(400).send({ error: "Invalid, expired, or already-used reset token" });
    }

    reply.clearCookie("pf_refresh", { path: "/" });
    return reply.send({ ok: true });
  });

  // GET /auth/me (Never returns passwordHash)
  app.get("/auth/me", { preHandler: [requireAuth] }, async (req, reply) => {
    const user = await app.db.query.users.findFirst({
      where: eq(users.id, req.auth!.userId),
      columns: { id: true, name: true, email: true, phone: true, role: true, isGuest: true, isActive: true },
    });
    if (!user) return reply.code(404).send({ error: "User not found" });
    return reply.send({ user });
  });

  app.get("/admin/ping", { preHandler: [requireAuth, requireRole("SUPER_ADMIN")] }, async () => {
    return { scope: "SUPER_ADMIN", ok: true };
  });

  app.get(
    "/shopkeeper/ping",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async () => {
      return { scope: "SHOPKEEPER", ok: true };
    },
  );
}
