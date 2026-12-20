import { and, desc, eq, gte, ilike, inArray, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  auditLogs,
  ledgerEntries,
  notifications,
  orders,
  platformSettings,
  printerAlerts,
  printers,
  refunds,
  shops,
  supportTickets,
  users,
} from "@printflow/db";
import { env } from "../config/env.ts";
import { getIstDateString } from "../lib/orderState.ts";
import { publishNotification, realtimeBus } from "../lib/realtime.ts";
import { creditWallet } from "../lib/wallet.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const updateSettingsSchema = z.object({
  defaultCommissionBps: z.number().int().min(0).max(5000).optional(),
  minOrderPaise: z.number().int().min(0).max(100_000).optional(),
  shopSubscriptionMonthlyPaise: z.number().int().min(0).max(10_000_000).optional(),
  walletEnabled: z.boolean().optional(),
  autoRefundToWalletMaxPaise: z.number().int().min(0).max(500_000).optional(),
});

const updateUserStatusSchema = z.object({
  isActive: z.boolean(),
  reason: z.string().trim().max(300).optional(),
});

const resolveTicketSchema = z.object({
  status: z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]),
  resolutionNote: z.string().trim().max(1000).optional(),
  creditWalletPaise: z.number().int().min(1).max(500_000).optional(),
});

const broadcastSchema = z.object({
  audience: z.enum(["ALL", "CUSTOMERS", "SHOPKEEPERS"]).default("ALL"),
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(3).max(600),
});

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const ALLOWED_ORDER_STATUSES = new Set([
  "CREATED",
  "PAYMENT_PENDING",
  "PAID",
  "QUEUED",
  "PRINTING",
  "READY",
  "COLLECTED",
  "FAILED",
  "CANCELLED",
  "REFUNDED",
]);

const ALLOWED_TICKET_STATUSES = new Set(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);
const ALLOWED_TICKET_CATEGORIES = new Set([
  "PAYMENT_DISPUTE",
  "PRINT_QUALITY",
  "REFUND_REQUEST",
  "PRINTER_ISSUE",
  "OTHER",
]);

function sanitizeOrderForAdmin(ord: typeof orders.$inferSelect) {
  const { pickupPinHash: _hash, priceBreakdownJson, ...rest } = ord;
  const bd = { ...((priceBreakdownJson ?? {}) as Record<string, unknown>) };
  delete bd.sealedPickupPin;
  return { ...rest, priceBreakdownJson: bd };
}

export async function adminControlRoutes(app: FastifyInstance) {
  const adminGuard = { preHandler: [requireAuth, requireRole("SUPER_ADMIN")] };

  // GET /admin/settings — Load or initialize global dynamic platform config
  app.get("/admin/settings", adminGuard, async (_req, reply) => {
    await app.db
      .insert(platformSettings)
      .values({ id: "global" })
      .onConflictDoNothing();

    const [settings] = await app.db
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.id, "global"))
      .limit(1);

    return reply.send({ settings });
  });

  // PATCH /admin/settings — Update commission, subscription & wallet rules + audit log
  app.patch("/admin/settings", adminGuard, async (req, reply) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid platform settings", details: parsed.error.flatten() });
    }

    await app.db
      .insert(platformSettings)
      .values({ id: "global" })
      .onConflictDoNothing();

    const now = new Date();
    const [updated] = await app.db
      .update(platformSettings)
      .set({
        ...parsed.data,
        updatedBy: req.auth!.userId,
        updatedAt: now,
      })
      .where(eq(platformSettings.id, "global"))
      .returning();

    await app.db.insert(auditLogs).values({
      actorId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: "PLATFORM_SETTINGS_UPDATED",
      targetType: "platform_settings",
      targetId: "global",
      metadataJson: parsed.data,
      ipAddress: req.ip,
    });

    return reply.send({ settings: updated });
  });

  // GET /admin/users — Searchable platform user directory (never returns passwordHash)
  app.get<{ Querystring: { role?: string; q?: string; limit?: string } }>(
    "/admin/users",
    adminGuard,
    async (req, reply) => {
      const limit = Math.max(1, Math.min(200, Number(req.query?.limit ?? 50) || 50));
      const conditions = [];

      if (
        req.query?.role === "CUSTOMER" ||
        req.query?.role === "SHOPKEEPER" ||
        req.query?.role === "SUPER_ADMIN"
      ) {
        conditions.push(eq(users.role, req.query.role));
      }

      if (req.query?.q && req.query.q.trim().length > 0) {
        const pattern = `%${escapeLikePattern(req.query.q.trim())}%`;
        conditions.push(or(ilike(users.name, pattern), ilike(users.email, pattern)));
      }

      const baseQuery = app.db
        .select({
          id: users.id,
          role: users.role,
          name: users.name,
          email: users.email,
          phone: users.phone,
          isGuest: users.isGuest,
          isActive: users.isActive,
          createdAt: users.createdAt,
        })
        .from(users);

      const rows =
        conditions.length > 0
          ? await baseQuery
              .where(and(...conditions))
              .orderBy(desc(users.createdAt))
              .limit(limit)
          : await baseQuery.orderBy(desc(users.createdAt)).limit(limit);

      return reply.send({ users: rows });
    },
  );

  // PATCH /admin/users/:userId/status — Suspend/restore user + instant SSE kick + audit log
  app.patch<{ Params: { userId: string } }>(
    "/admin/users/:userId/status",
    adminGuard,
    async (req, reply) => {
      const { userId } = req.params;
      if (!UUID_REGEX.test(userId)) {
        return reply.code(400).send({ error: "Invalid user ID format" });
      }
      if (userId === req.auth!.userId) {
        return reply.code(400).send({ error: "Super Admin cannot suspend their own account" });
      }

      const parsed = updateUserStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid status payload" });
      }

      const [updated] = await app.db
        .update(users)
        .set({ isActive: parsed.data.isActive, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          role: users.role,
          name: users.name,
          email: users.email,
          isActive: users.isActive,
        });

      if (!updated) {
        return reply.code(404).send({ error: "User not found" });
      }

      if (!parsed.data.isActive) {
        realtimeBus.disconnectUser(userId, "Account suspended by PrintFlow Admin");
      }

      await app.db.insert(auditLogs).values({
        actorId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: parsed.data.isActive ? "USER_RESTORED" : "USER_SUSPENDED",
        targetType: "user",
        targetId: userId,
        metadataJson: { reason: parsed.data.reason ?? null },
        ipAddress: req.ip,
      });

      return reply.send({ user: updated });
    },
  );

  // GET /admin/orders — Searchable platform orders (strictly strips pickup PINs)
  app.get<{ Querystring: { status?: string; shopId?: string; q?: string; limit?: string } }>(
    "/admin/orders",
    adminGuard,
    async (req, reply) => {
      const limit = Math.max(1, Math.min(200, Number(req.query?.limit ?? 50) || 50));
      const conditions = [];

      if (req.query?.shopId) {
        if (!UUID_REGEX.test(req.query.shopId)) {
          return reply.code(400).send({ error: "Invalid shopId filter" });
        }
        conditions.push(eq(orders.shopId, req.query.shopId));
      }
      if (req.query?.status && req.query.status.trim().length > 0) {
        const st = req.query.status.trim().toUpperCase();
        if (!ALLOWED_ORDER_STATUSES.has(st)) {
          return reply.code(400).send({ error: "Invalid order status filter" });
        }
        conditions.push(sql`${orders.status}::text = ${st}`);
      }
      if (req.query?.q && req.query.q.trim().length > 0) {
        conditions.push(ilike(orders.orderCode, `%${escapeLikePattern(req.query.q.trim())}%`));
      }

      const query = app.db.select().from(orders);
      const rows =
        conditions.length > 0
          ? await query.where(and(...conditions)).orderBy(desc(orders.createdAt)).limit(limit)
          : await query.orderBy(desc(orders.createdAt)).limit(limit);

      return reply.send({ orders: rows.map(sanitizeOrderForAdmin) });
    },
  );

  // GET /admin/printers — Fleet-wide printer status + open alert counts
  app.get("/admin/printers", adminGuard, async (_req, reply) => {
    const [allPrinters, allShops, openAlerts] = await Promise.all([
      app.db.select().from(printers).orderBy(desc(printers.updatedAt)).limit(200),
      app.db.select({ id: shops.id, name: shops.name, city: shops.city }).from(shops),
      app.db
        .select({ printerId: printerAlerts.printerId })
        .from(printerAlerts)
        .where(eq(printerAlerts.isResolved, false)),
    ]);

    const shopMap = new Map(allShops.map((s) => [s.id, s]));
    const alertCounts = new Map<string, number>();
    for (const a of openAlerts) {
      alertCounts.set(a.printerId, (alertCounts.get(a.printerId) ?? 0) + 1);
    }

    return reply.send({
      printers: allPrinters.map((p) => ({
        ...p,
        shopName: shopMap.get(p.shopId)?.name ?? "Unknown Shop",
        shopCity: shopMap.get(p.shopId)?.city ?? "",
        openAlertCount: alertCounts.get(p.id) ?? 0,
      })),
    });
  });

  // GET /admin/refunds — Platform-wide refund records
  app.get("/admin/refunds", adminGuard, async (_req, reply) => {
    const rows = await app.db
      .select()
      .from(refunds)
      .orderBy(desc(refunds.createdAt))
      .limit(100);
    return reply.send({ refunds: rows });
  });

  // GET /admin/tickets — Complaints & disputes desk
  app.get<{ Querystring: { status?: string; category?: string } }>(
    "/admin/tickets",
    adminGuard,
    async (req, reply) => {
      const conditions = [];
      if (req.query?.status) {
        const st = req.query.status.trim().toUpperCase();
        if (!ALLOWED_TICKET_STATUSES.has(st)) {
          return reply.code(400).send({ error: "Invalid ticket status filter" });
        }
        conditions.push(sql`${supportTickets.status}::text = ${st}`);
      }
      if (req.query?.category) {
        const cat = req.query.category.trim().toUpperCase();
        if (!ALLOWED_TICKET_CATEGORIES.has(cat)) {
          return reply.code(400).send({ error: "Invalid ticket category filter" });
        }
        conditions.push(sql`${supportTickets.category}::text = ${cat}`);
      }

      const query = app.db.select().from(supportTickets);
      const rows =
        conditions.length > 0
          ? await query
              .where(and(...conditions))
              .orderBy(desc(supportTickets.createdAt))
              .limit(100)
          : await query.orderBy(desc(supportTickets.createdAt)).limit(100);

      return reply.send({ tickets: rows });
    },
  );

  // PATCH /admin/tickets/:ticketId — Resolve dispute + optional idempotent wallet credit
  app.patch<{ Params: { ticketId: string } }>(
    "/admin/tickets/:ticketId",
    adminGuard,
    async (req, reply) => {
      const { ticketId } = req.params;
      if (!UUID_REGEX.test(ticketId)) {
        return reply.code(400).send({ error: "Invalid ticket ID format" });
      }
      const parsed = resolveTicketSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: "Invalid resolution payload", details: parsed.error.flatten() });
      }

      const [existing] = await app.db
        .select()
        .from(supportTickets)
        .where(eq(supportTickets.id, ticketId))
        .limit(1);
      if (!existing) {
        return reply.code(404).send({ error: "Ticket not found" });
      }

      // Guard against accidental over-crediting typos when ticket references an order
      if (parsed.data.creditWalletPaise && existing.orderId) {
        const [refOrder] = await app.db
          .select({ totalPaise: orders.totalPaise })
          .from(orders)
          .where(eq(orders.id, existing.orderId))
          .limit(1);
        if (refOrder && parsed.data.creditWalletPaise > refOrder.totalPaise) {
          return reply.code(400).send({
            error: `Wallet credit (${parsed.data.creditWalletPaise} paise) cannot exceed order total (${refOrder.totalPaise} paise)`,
          });
        }
      }

      const now = new Date();
      const isResolvedState = parsed.data.status === "RESOLVED" || parsed.data.status === "CLOSED";

      const [updated] = await app.db
        .update(supportTickets)
        .set({
          status: parsed.data.status,
          resolutionNote: parsed.data.resolutionNote ?? existing.resolutionNote,
          resolvedBy: isResolvedState ? req.auth!.userId : existing.resolvedBy,
          resolvedAt: isResolvedState ? now : existing.resolvedAt,
          updatedAt: now,
        })
        .where(eq(supportTickets.id, ticketId))
        .returning();

      let walletCreditResult = null;
      if (parsed.data.creditWalletPaise && parsed.data.creditWalletPaise > 0) {
        walletCreditResult = await creditWallet(app.db, {
          userId: existing.userId,
          orderId: existing.orderId,
          type: "REFUND_CREDIT",
          amountPaise: parsed.data.creditWalletPaise,
          idempotencyKey: `ticket-resolution:${existing.id}`,
          note: parsed.data.resolutionNote ?? `Dispute resolution credit for ${existing.ticketCode}`,
        });
      }

      await app.db.insert(auditLogs).values({
        actorId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: "TICKET_UPDATED",
        targetType: "support_ticket",
        targetId: existing.id,
        metadataJson: {
          status: parsed.data.status,
          creditedPaise: parsed.data.creditWalletPaise ?? 0,
        },
        ipAddress: req.ip,
      });

      await publishNotification(app.db, {
        userId: existing.userId,
        type: "TICKET_UPDATED",
        title: `Ticket ${existing.ticketCode}: ${parsed.data.status}`,
        body: parsed.data.resolutionNote ?? "Your support ticket status has been updated.",
        data: { ticketId: existing.id, status: parsed.data.status },
      });

      return reply.send({ ticket: updated, walletCredit: walletCreditResult });
    },
  );

  // POST /admin/notifications/broadcast — Platform announcements (persistent + live SSE)
  app.post(
    "/admin/notifications/broadcast",
    {
      preHandler: adminGuard.preHandler,
      config: {
        rateLimit: {
          max: env.NODE_ENV === "test" ? 50 : 5,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
    const parsed = broadcastSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid broadcast payload", details: parsed.error.flatten() });
    }

    const roleFilter =
      parsed.data.audience === "CUSTOMERS"
        ? and(eq(users.isActive, true), eq(users.isGuest, false), eq(users.role, "CUSTOMER"))
        : parsed.data.audience === "SHOPKEEPERS"
          ? and(eq(users.isActive, true), eq(users.role, "SHOPKEEPER"))
          : and(eq(users.isActive, true), eq(users.isGuest, false));

    const recipients = await app.db
      .select({ id: users.id })
      .from(users)
      .where(roleFilter)
      .limit(2000);

    const BATCH_SIZE = 100;
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const slice = recipients.slice(i, i + BATCH_SIZE);
      await app.db.insert(notifications).values(
        slice.map((r) => ({
          userId: r.id,
          type: "ADMIN_BROADCAST",
          title: parsed.data.title,
          body: parsed.data.body,
          dataJson: { audience: parsed.data.audience },
          isRead: false,
        })),
      );
      for (const r of slice) {
        realtimeBus.emitToUser(r.id, "NOTIFICATION", {
          type: "ADMIN_BROADCAST",
          title: parsed.data.title,
          body: parsed.data.body,
        });
      }
    }

    await app.db.insert(auditLogs).values({
      actorId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: "ADMIN_BROADCAST_SENT",
      targetType: "notification",
      targetId: parsed.data.audience,
      metadataJson: { title: parsed.data.title, recipientCount: recipients.length },
      ipAddress: req.ip,
    });

    return reply.code(201).send({
      sentCount: recipients.length,
      audience: parsed.data.audience,
    });
  });

  // GET /admin/analytics — Platform KPIs & IST-bucketed daily revenue trend
  app.get<{ Querystring: { days?: string } }>("/admin/analytics", adminGuard, async (req, reply) => {
    const rawDays = Number(req.query?.days ?? 30);
    const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(365, Math.round(rawDays))) : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const [
      userCounts,
      shopCounts,
      printerCounts,
      openTicketsRow,
      periodOrders,
      periodLedger,
    ] = await Promise.all([
      app.db
        .select({
          total: sql<number>`count(*)::int`,
          registered: sql<number>`count(*) FILTER (WHERE NOT is_guest)::int`,
        })
        .from(users),
      app.db
        .select({
          total: sql<number>`count(*)::int`,
          approved: sql<number>`count(*) FILTER (WHERE is_approved)::int`,
        })
        .from(shops),
      app.db
        .select({
          total: sql<number>`count(*)::int`,
          online: sql<number>`count(*) FILTER (WHERE status = 'ONLINE')::int`,
        })
        .from(printers),
      app.db
        .select({ count: sql<number>`count(*)::int` })
        .from(supportTickets)
        .where(inArray(supportTickets.status, ["OPEN", "IN_PROGRESS"])),
      app.db
        .select({
          status: orders.status,
          totalPaise: orders.totalPaise,
          priceBreakdownJson: orders.priceBreakdownJson,
          createdAt: orders.createdAt,
        })
        .from(orders)
        .where(gte(orders.createdAt, since)),
      app.db
        .select({ type: ledgerEntries.type, amountPaise: ledgerEntries.amountPaise })
        .from(ledgerEntries)
        .where(gte(ledgerEntries.createdAt, since)),
    ]);

    let grossVolumePaise = 0;
    let platformRevenuePaise = 0;
    let refundsTotalPaise = 0;

    for (const l of periodLedger) {
      if (l.type === "ORDER_CREDIT") grossVolumePaise += l.amountPaise;
      else if (l.type === "PLATFORM_FEE_DEBIT") platformRevenuePaise += Math.abs(l.amountPaise);
      else if (l.type === "REFUND_DEBIT") refundsTotalPaise += Math.abs(l.amountPaise);
    }

    const paidStatuses = new Set(["PAID", "QUEUED", "PRINTING", "READY", "COLLECTED"]);
    let totalPagesPrinted = 0;
    const dailyMap = new Map<string, { date: string; orders: number; volumePaise: number }>();

    for (const ord of periodOrders) {
      if (!paidStatuses.has(ord.status)) continue;
      const key = getIstDateString(ord.createdAt);
      if (!dailyMap.has(key)) dailyMap.set(key, { date: key, orders: 0, volumePaise: 0 });
      const bucket = dailyMap.get(key)!;
      bucket.orders += 1;
      bucket.volumePaise += ord.totalPaise;
      const bd = (ord.priceBreakdownJson ?? {}) as { totalPagesPrinted?: number };
      totalPagesPrinted += Number(bd.totalPagesPrinted ?? 0);
    }

    return reply.send({
      periodDays: days,
      kpis: {
        usersTotal: userCounts[0]?.total ?? 0,
        usersRegistered: userCounts[0]?.registered ?? 0,
        shopsTotal: shopCounts[0]?.total ?? 0,
        shopsApproved: shopCounts[0]?.approved ?? 0,
        printersTotal: printerCounts[0]?.total ?? 0,
        printersOnline: printerCounts[0]?.online ?? 0,
        openTickets: openTicketsRow[0]?.count ?? 0,
        ordersInPeriod: periodOrders.length,
        totalPagesPrinted,
        grossVolumePaise,
        platformRevenuePaise,
        refundsTotalPaise,
      },
      daily: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    });
  });
}
