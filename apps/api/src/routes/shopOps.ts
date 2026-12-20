import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ledgerEntries,
  orders,
  printerAlerts,
  printers,
  printJobs,
  shops,
} from "@printflow/db";
import { env } from "../config/env.ts";
import { getIstDateString, verifyPickupPin } from "../lib/orderState.ts";
import { publishNotification, realtimeBus } from "../lib/realtime.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

const dayScheduleSchema = z.object({
  open: z.string().regex(HHMM_REGEX, "Use HH:MM 24h format"),
  close: z.string().regex(HHMM_REGEX, "Use HH:MM 24h format"),
  closed: z.boolean().default(false),
});

const shopTimingsSchema = z.object({
  timezone: z.string().trim().min(2).max(60).default("Asia/Kolkata"),
  days: z.object({
    mon: dayScheduleSchema,
    tue: dayScheduleSchema,
    wed: dayScheduleSchema,
    thu: dayScheduleSchema,
    fri: dayScheduleSchema,
    sat: dayScheduleSchema,
    sun: dayScheduleSchema,
  }),
});

const collectQrSchema = z.object({
  qrPayload: z.string().trim().min(10).max(200),
});

function csvCell(val: string | number): string {
  const s = String(val);
  // Neutralize CSV formula injection (=, +, -, @, tab, CR)
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function safeFilenameToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "shop";
}

export async function shopOpsRoutes(app: FastifyInstance) {
  // PATCH /shops/:shopId/timings — Update structured weekly operating hours
  app.patch<{ Params: { shopId: string } }>(
    "/shops/:shopId/timings",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params;
      if (!UUID_REGEX.test(shopId)) {
        return reply.code(400).send({ error: "Invalid shop ID format" });
      }

      const parsed = shopTimingsSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: "Invalid shop timings format", details: parsed.error.flatten() });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) {
        return reply.code(404).send({ error: "Shop not found" });
      }
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }

      const [updated] = await app.db
        .update(shops)
        .set({ timingsJson: parsed.data, updatedAt: new Date() })
        .where(eq(shops.id, shopId))
        .returning();

      return reply.send({ shop: updated });
    },
  );

  // POST /orders/:id/retry-print — Re-dispatch a FAILED print job (max 5 attempts)
  app.post<{ Params: { id: string } }>(
    "/orders/:id/retry-print",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }

      const [ordMeta] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!ordMeta) {
        return reply.code(404).send({ error: "Order not found" });
      }
      const [shop] = await app.db
        .select({ ownerId: shops.ownerId })
        .from(shops)
        .where(eq(shops.id, ordMeta.shopId))
        .limit(1);
      if (req.auth!.role !== "SUPER_ADMIN" && shop?.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: order belongs to another shop" });
      }

      const result = await app.db.transaction(async (tx) => {
        const locked = await tx.execute(
          sql`SELECT id, order_code, shop_id, printer_id, customer_id, status FROM orders WHERE id = ${id} FOR UPDATE`,
        );
        const ord = locked.rows[0] as
          | {
              id: string;
              order_code: string;
              shop_id: string;
              printer_id: string;
              customer_id: string;
              status: string;
            }
          | undefined;
        if (!ord) return { error: 404 as const, message: "Order not found" };

        const existingJobs = await tx
          .select()
          .from(printJobs)
          .where(eq(printJobs.orderId, ord.id))
          .orderBy(desc(printJobs.attemptNo));

        const latestJob = existingJobs[0];
        const canRetry =
          ord.status === "FAILED" ||
          ((ord.status === "PAID" || ord.status === "QUEUED") && latestJob?.status === "ERROR");

        if (!canRetry) {
          return {
            error: 409 as const,
            message: `Order in status ${ord.status} cannot be retried`,
          };
        }

        const [targetPrinter] = await tx
          .select({ status: printers.status })
          .from(printers)
          .where(eq(printers.id, ord.printer_id))
          .limit(1);
        if (!targetPrinter || targetPrinter.status === "DISABLED") {
          return {
            error: 409 as const,
            message: "Assigned printer is currently disabled; re-enable it before retrying",
          };
        }

        const nextAttemptNo = (latestJob?.attemptNo ?? 0) + 1;
        if (nextAttemptNo > 5) {
          return {
            error: 409 as const,
            message: "Maximum print retry limit (5 attempts) reached; please issue a refund",
          };
        }

        const [newJob] = await tx
          .insert(printJobs)
          .values({
            orderId: ord.id,
            printerId: ord.printer_id,
            attemptNo: nextAttemptNo,
            status: "DISPATCHED",
          })
          .returning();

        const [updatedOrder] = await tx
          .update(orders)
          .set({ status: "PAID", updatedAt: new Date() })
          .where(eq(orders.id, ord.id))
          .returning();

        return { ok: true as const, order: updatedOrder, printJob: newJob };
      });

      if ("error" in result && result.error !== undefined) {
        return reply.code(result.error).send({ error: result.message });
      }

      realtimeBus.emitToShop(result.order.shopId, "QUEUE_UPDATE", {
        orderId: result.order.id,
        orderCode: result.order.orderCode,
        status: "PAID",
        attemptNo: result.printJob.attemptNo,
      });
      realtimeBus.emitToUser(result.order.customerId, "ORDER_STATUS", {
        orderId: result.order.id,
        orderCode: result.order.orderCode,
        status: "PAID",
        retrying: true,
      });

      return reply.code(201).send({
        order: result.order,
        printJob: result.printJob,
      });
    },
  );

  // POST /shops/:shopId/collect-qr — Shopkeeper scans customer's Pickup QR pass (PF-PICKUP:<orderId>:<pin>)
  app.post<{ Params: { shopId: string } }>(
    "/shops/:shopId/collect-qr",
    {
      preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")],
      config: {
        rateLimit: {
          max: env.NODE_ENV === "test" ? 100 : 15,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
      const { shopId } = req.params;
      if (!UUID_REGEX.test(shopId)) {
        return reply.code(400).send({ error: "Invalid shop ID format" });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) {
        return reply.code(404).send({ error: "Shop not found" });
      }
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }

      const parsed = collectQrSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid QR payload" });
      }

      const match = /^PF-PICKUP:([0-9a-f-]{36}):(\d{4})$/i.exec(parsed.data.qrPayload);
      if (!match) {
        return reply.code(400).send({ error: "Malformed PrintFlow pickup QR payload" });
      }
      const [, orderId, pin] = match;

      const outcome = await app.db.transaction(async (tx) => {
        const locked = await tx.execute(
          sql`SELECT id, order_code, shop_id, customer_id, status, pickup_pin_hash, daily_token_no
              FROM orders WHERE id = ${orderId} FOR UPDATE`,
        );
        const ord = locked.rows[0] as
          | {
              id: string;
              order_code: string;
              shop_id: string;
              customer_id: string;
              status: string;
              pickup_pin_hash: string | null;
              daily_token_no: number | null;
            }
          | undefined;

        if (!ord) return { error: 404 as const, message: "Order not found" };
        if (ord.shop_id !== shopId) {
          return { error: 403 as const, message: "QR code belongs to a different print shop" };
        }
        if (ord.status !== "READY") {
          return {
            error: 409 as const,
            message: `Order cannot be collected in status ${ord.status} (must be READY)`,
          };
        }
        if (!verifyPickupPin(ord.id, pin, ord.pickup_pin_hash)) {
          return { error: 403 as const, message: "Invalid pickup QR / PIN" };
        }

        const now = new Date();
        const [collected] = await tx
          .update(orders)
          .set({ status: "COLLECTED", collectedAt: now, updatedAt: now })
          .where(eq(orders.id, ord.id))
          .returning();

        return { ok: true as const, order: collected };
      });

      if ("error" in outcome && outcome.error !== undefined) {
        return reply.code(outcome.error).send({ error: outcome.message });
      }

      realtimeBus.emitToUser(outcome.order.customerId, "ORDER_STATUS", {
        orderId: outcome.order.id,
        orderCode: outcome.order.orderCode,
        status: "COLLECTED",
      });
      realtimeBus.emitToShop(shopId, "QUEUE_UPDATE", {
        orderId: outcome.order.id,
        orderCode: outcome.order.orderCode,
        status: "COLLECTED",
      });
      await publishNotification(app.db, {
        userId: outcome.order.customerId,
        type: "ORDER_COLLECTED",
        title: `Order ${outcome.order.orderCode} Collected`,
        body: "Thank you for printing with PrintFlow!",
        data: { orderId: outcome.order.id },
      });

      return reply.send({
        collected: true,
        order: {
          id: outcome.order.id,
          orderCode: outcome.order.orderCode,
          dailyTokenNo: outcome.order.dailyTokenNo,
          status: outcome.order.status,
          collectedAt: outcome.order.collectedAt,
        },
      });
    },
  );

  // GET /shops/:shopId/alerts — List hardware / paper / toner alerts for a shop
  app.get<{ Params: { shopId: string }; Querystring: { includeResolved?: string } }>(
    "/shops/:shopId/alerts",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params;
      if (!UUID_REGEX.test(shopId)) {
        return reply.code(400).send({ error: "Invalid shop ID format" });
      }
      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) return reply.code(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const includeResolved = req.query?.includeResolved === "true";
      const whereClause = includeResolved
        ? eq(printerAlerts.shopId, shopId)
        : and(eq(printerAlerts.shopId, shopId), eq(printerAlerts.isResolved, false));

      const rows = await app.db
        .select()
        .from(printerAlerts)
        .where(whereClause)
        .orderBy(desc(printerAlerts.createdAt))
        .limit(100);

      return reply.send({ alerts: rows });
    },
  );

  // PATCH /shops/:shopId/alerts/:alertId/resolve — Manually resolve a printer alert
  app.patch<{ Params: { shopId: string; alertId: string } }>(
    "/shops/:shopId/alerts/:alertId/resolve",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId, alertId } = req.params;
      if (!UUID_REGEX.test(shopId) || !UUID_REGEX.test(alertId)) {
        return reply.code(400).send({ error: "Invalid ID format" });
      }
      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) return reply.code(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const [resolved] = await app.db
        .update(printerAlerts)
        .set({ isResolved: true, resolvedAt: new Date() })
        .where(and(eq(printerAlerts.id, alertId), eq(printerAlerts.shopId, shopId)))
        .returning();

      if (!resolved) return reply.code(404).send({ error: "Alert not found" });
      return reply.send({ alert: resolved });
    },
  );

  // GET /shops/:shopId/reports/summary — Daily sales, revenue, print volume & payout statement (+ CSV)
  app.get<{ Params: { shopId: string }; Querystring: { days?: string; format?: string } }>(
    "/shops/:shopId/reports/summary",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params;
      if (!UUID_REGEX.test(shopId)) {
        return reply.code(400).send({ error: "Invalid shop ID format" });
      }
      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) return reply.code(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const rawDays = Number(req.query?.days ?? 7);
      const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(90, Math.round(rawDays))) : 7;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const [shopOrders, shopLedger] = await Promise.all([
        app.db
          .select()
          .from(orders)
          .where(and(eq(orders.shopId, shopId), gte(orders.createdAt, since)))
          .orderBy(desc(orders.createdAt)),
        app.db
          .select()
          .from(ledgerEntries)
          .where(and(eq(ledgerEntries.shopId, shopId), gte(ledgerEntries.createdAt, since))),
      ]);

      let grossSalesPaise = 0;
      let platformCommissionPaise = 0;
      let refundsPaise = 0;
      let payoutsPaise = 0;

      for (const entry of shopLedger) {
        if (entry.type === "ORDER_CREDIT") grossSalesPaise += entry.amountPaise;
        else if (entry.type === "PLATFORM_FEE_DEBIT")
          platformCommissionPaise += Math.abs(entry.amountPaise);
        else if (entry.type === "REFUND_DEBIT") refundsPaise += Math.abs(entry.amountPaise);
        else if (entry.type === "PAYOUT_DEBIT") payoutsPaise += Math.abs(entry.amountPaise);
      }

      const netPayoutPaise = grossSalesPaise - platformCommissionPaise - refundsPaise - payoutsPaise;
      const gstOnCommissionPaise = Math.round((platformCommissionPaise * 18) / 118);

      const paidStatuses = new Set(["PAID", "QUEUED", "PRINTING", "READY", "COLLECTED"]);
      let paidOrders = 0;
      let refundedOrders = 0;
      let totalPagesPrinted = 0;

      const dailyMap = new Map<
        string,
        {
          date: string;
          ordersCount: number;
          pagesPrinted: number;
          grossSalesPaise: number;
          commissionPaise: number;
          netPayoutPaise: number;
        }
      >();

      for (const ord of shopOrders) {
        const dayKey = getIstDateString(ord.createdAt);
        if (!dailyMap.has(dayKey)) {
          dailyMap.set(dayKey, {
            date: dayKey,
            ordersCount: 0,
            pagesPrinted: 0,
            grossSalesPaise: 0,
            commissionPaise: 0,
            netPayoutPaise: 0,
          });
        }
        const bucket = dailyMap.get(dayKey)!;
        if (ord.status === "REFUNDED") {
          refundedOrders++;
        } else if (paidStatuses.has(ord.status)) {
          paidOrders++;
          const bd = (ord.priceBreakdownJson ?? {}) as {
            totalPagesPrinted?: number;
            platformFeePaise?: number;
            shopNetPaise?: number;
          };
          const pages = Number(bd.totalPagesPrinted ?? 0);
          const fee = Number(bd.platformFeePaise ?? 0);
          const net = Number(bd.shopNetPaise ?? ord.totalPaise - fee);
          totalPagesPrinted += pages;
          bucket.ordersCount += 1;
          bucket.pagesPrinted += pages;
          bucket.grossSalesPaise += ord.totalPaise;
          bucket.commissionPaise += fee;
          bucket.netPayoutPaise += net;
        }
      }

      const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

      if (req.query?.format === "csv") {
        const header =
          "Date,Paid Orders,Pages Printed,Gross Sales (INR),Platform Fee (INR),Net Payout (INR)";
        const lines = daily.map((d) =>
          [
            csvCell(d.date),
            csvCell(d.ordersCount),
            csvCell(d.pagesPrinted),
            csvCell((d.grossSalesPaise / 100).toFixed(2)),
            csvCell((d.commissionPaise / 100).toFixed(2)),
            csvCell((d.netPayoutPaise / 100).toFixed(2)),
          ].join(","),
        );
        const csv = [header, ...lines].join("\n") + "\n";
        const slug = safeFilenameToken(shop.qrSlug);
        return reply
          .header("Content-Type", "text/csv; charset=utf-8")
          .header("Content-Disposition", `attachment; filename="payout-report-${slug}.csv"`)
          .header("X-Content-Type-Options", "nosniff")
          .send(csv);
      }

      return reply.send({
        shopId,
        shopName: shop.name,
        periodDays: days,
        totals: {
          totalOrders: shopOrders.length,
          paidOrders,
          refundedOrders,
          totalPagesPrinted,
          grossSalesPaise,
          platformCommissionPaise,
          gstOnCommissionPaise,
          refundsPaise,
          payoutsPaise,
          netPayoutPaise,
        },
        daily,
      });
    },
  );
}
