import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { notifications, shops, users } from "@printflow/db";
import { env } from "../config/env.ts";
import { verifyAccessToken, verifyGuestCookie, type AuthContext } from "../lib/crypto.ts";
import { MAX_STREAMS_PER_USER, realtimeBus, type RealtimeEvent } from "../lib/realtime.ts";
import { requireAuth } from "../middleware/auth.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatSseFrame(ev: RealtimeEvent): string {
  return `id: ${ev.id}\nevent: ${ev.event}\ndata: ${JSON.stringify({
    ...ev.data,
    timestamp: ev.timestamp,
  })}\n\n`;
}

async function authenticateStreamRequest(
  app: FastifyInstance,
  req: FastifyRequest,
): Promise<AuthContext | null> {
  let tokenCtx: AuthContext | null = null;
  const query = req.query as { ticket?: string } | undefined;

  if (query?.ticket && typeof query.ticket === "string") {
    tokenCtx = realtimeBus.consumeSseTicket(query.ticket);
  }

  if (!tokenCtx) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      tokenCtx = await verifyAccessToken(authHeader.slice(7));
    }
  }

  if (!tokenCtx && req.cookies.pf_guest) {
    tokenCtx = await verifyGuestCookie(req.cookies.pf_guest);
  }

  if (!tokenCtx) return null;

  const dbUser = await app.db.query.users.findFirst({
    where: eq(users.id, tokenCtx.userId),
    columns: { id: true, role: true, isGuest: true, isActive: true },
  });

  if (!dbUser || !dbUser.isActive) return null;
  return { userId: dbUser.id, role: dbUser.role, isGuest: dbUser.isGuest };
}

export async function eventRoutes(app: FastifyInstance) {
  // POST /events/ticket — Mint a single-use 60s opaque SSE ticket for browser EventSource
  app.post(
    "/events/ticket",
    {
      preHandler: [requireAuth],
      config: {
        rateLimit: {
          max: env.NODE_ENV === "test" ? 200 : 30,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
      const minted = realtimeBus.mintSseTicket(req.auth!);
      return reply.code(201).send(minted);
    },
  );

  // GET /events/stream — Role-scoped & tenant-isolated Server-Sent Events stream
  app.get("/events/stream", async (req, reply) => {
    const auth = await authenticateStreamRequest(app, req);
    if (!auth) {
      return reply.code(401).send({ error: "Authentication required for event stream" });
    }

    if (!realtimeBus.canOpenStream(auth.userId)) {
      return reply.code(429).send({
        error: `Too many active live connections (max ${MAX_STREAMS_PER_USER} per user)`,
      });
    }

    const channels: string[] = [`user:${auth.userId}`];

    if (auth.role === "SHOPKEEPER") {
      const ownedShops = await app.db
        .select({ id: shops.id })
        .from(shops)
        .where(eq(shops.ownerId, auth.userId));
      for (const s of ownedShops) {
        channels.push(`shop:${s.id}`);
      }
    } else if (auth.role === "SUPER_ADMIN") {
      channels.push("admin:global");
    }

    reply.hijack();

    const headers: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    };

    const origin = req.headers.origin;
    if (origin && origin === env.APP_URL) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Allow-Credentials"] = "true";
    }

    reply.raw.writeHead(200, headers);

    let cleanedUp = false;
    let unsubscribe = () => {};
    let heartbeat: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe();
      realtimeBus.unregisterStream(reply.raw);
    };

    const safeWrite = (chunk: string) => {
      if (cleanedUp || reply.raw.writableEnded || reply.raw.destroyed) {
        cleanup();
        return;
      }
      try {
        reply.raw.write(chunk);
      } catch {
        cleanup();
      }
    };

    const writeEvent = (ev: RealtimeEvent) => {
      safeWrite(formatSseFrame(ev));
    };

    realtimeBus.registerStream(auth.userId, reply.raw, cleanup);

    // Send immediate handshake event
    writeEvent({
      id: "connected",
      event: "connected",
      data: {
        userId: auth.userId,
        role: auth.role,
        channels,
      },
      timestamp: new Date().toISOString(),
    });

    unsubscribe = realtimeBus.subscribe(channels, writeEvent);

    heartbeat = setInterval(() => {
      safeWrite(": heartbeat\n\n");
    }, 25_000);
    heartbeat.unref();

    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);
    reply.raw.on("close", cleanup);
    reply.raw.on("error", cleanup);
  });

  // GET /notifications — Caller's latest 50 notifications + unreadCount (?unreadOnly=true)
  app.get<{ Querystring: { unreadOnly?: string } }>(
    "/notifications",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.auth!.userId;
      const unreadOnly = req.query?.unreadOnly === "true";

      const whereClause = unreadOnly
        ? and(eq(notifications.userId, userId), eq(notifications.isRead, false))
        : eq(notifications.userId, userId);

      const rows = await app.db
        .select()
        .from(notifications)
        .where(whereClause)
        .orderBy(desc(notifications.createdAt))
        .limit(50);

      const [unreadRow] = await app.db
        .select({ count: sql<number>`count(*)::int` })
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));

      return reply.send({
        notifications: rows,
        unreadCount: unreadRow?.count ?? 0,
      });
    },
  );

  // PATCH /notifications/:id/read — Mark a single notification read (strict owner check)
  app.patch<{ Params: { id: string } }>(
    "/notifications/:id/read",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid notification ID format" });
      }

      const [updated] = await app.db
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.id, id), eq(notifications.userId, req.auth!.userId)))
        .returning();

      if (!updated) {
        return reply.code(404).send({ error: "Notification not found" });
      }
      return reply.send({ notification: updated });
    },
  );

  // POST /notifications/read-all — Mark all unread notifications read for caller
  app.post("/notifications/read-all", { preHandler: [requireAuth] }, async (req, reply) => {
    const updated = await app.db
      .update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.userId, req.auth!.userId), eq(notifications.isRead, false)))
      .returning({ id: notifications.id });

    return reply.send({ updatedCount: updated.length });
  });
}
