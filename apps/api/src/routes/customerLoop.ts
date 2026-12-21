import crypto from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  documents,
  orders,
  payments,
  printers,
  shops,
  supportTickets,
} from "@printflow/db";
import { computePrinterEta } from "../lib/eta.ts";
import {
  decryptPickupPin,
  generateOrderCode,
  hashIdempotencyPayload,
  releaseReservedPaperStock,
} from "../lib/orderState.ts";
import {
  calculateOrderPrice,
  printConfigSchema,
  type PrinterCapabilities,
  type PrinterPricing,
} from "../lib/pricing.ts";
import { createGatewayOrder, getPublicRazorpayKeyId } from "../lib/razorpay.ts";
import { publishNotification, realtimeBus } from "../lib/realtime.ts";
import {
  WalletCheckoutError,
  getWalletBalancePaise,
  getWalletTransactions,
  payOrderWithWallet,
} from "../lib/wallet.ts";
import { requireAuth } from "../middleware/auth.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cancelRequestSchema = z.object({
  reason: z.string().trim().min(3).max(400).default("Customer requested cancellation"),
});

const createTicketSchema = z.object({
  orderId: z.string().uuid().optional(),
  shopId: z.string().uuid().optional(),
  category: z.enum([
    "PAYMENT_DISPUTE",
    "PRINT_QUALITY",
    "REFUND_REQUEST",
    "PRINTER_ISSUE",
    "OTHER",
  ]),
  subject: z.string().trim().min(3).max(160),
  description: z.string().trim().min(5).max(2000),
});

function makeTicketCode(): string {
  return `TKT-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function isPgUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

export async function customerLoopRoutes(app: FastifyInstance) {
  // GET /wallet — Caller's current PrintFlow Wallet balance & latest transactions
  app.get("/wallet", { preHandler: [requireAuth] }, async (req, reply) => {
    const userId = req.auth!.userId;
    const [balancePaise, transactions] = await Promise.all([
      getWalletBalancePaise(app.db, userId),
      getWalletTransactions(app.db, userId, 50),
    ]);
    return reply.send({ balancePaise, transactions });
  });

  // POST /orders/:id/pay-wallet — Race-proof transactional wallet checkout
  app.post<{ Params: { id: string } }>(
    "/orders/:id/pay-wallet",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }
      try {
        const res = await payOrderWithWallet(app.db, {
          orderId: id,
          userId: req.auth!.userId,
        });
        return reply.send({
          order: {
            id: res.order.id,
            orderCode: res.order.orderCode,
            status: res.order.status,
            dailyTokenNo: res.dailyTokenNo,
            totalPaise: res.order.totalPaise,
            paidAt: res.order.paidAt,
          },
          pickupPin: res.pickupPin,
          remainingBalancePaise: res.remainingBalancePaise,
        });
      } catch (err) {
        if (err instanceof WalletCheckoutError) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  // POST /orders/:id/repeat — Repeat a prior order with fresh live pricing & race-safe Idempotency-Key
  app.post<{ Params: { id: string } }>(
    "/orders/:id/repeat",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }

      const rawIdem = req.headers["idempotency-key"];
      const idempotencyKey = typeof rawIdem === "string" ? rawIdem.trim() : "";
      if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        return reply
          .code(400)
          .send({ error: "Idempotency-Key header (8-128 chars) is required" });
      }

      const userId = req.auth!.userId;
      const [prev] = await app.db
        .select()
        .from(orders)
        .where(eq(orders.id, id))
        .limit(1);

      if (!prev || prev.customerId !== userId) {
        return reply.code(404).send({ error: "Original order not found" });
      }

      const fetchReplay = async () => {
        const [existingIdem] = await app.db
          .select()
          .from(orders)
          .where(and(eq(orders.customerId, userId), eq(orders.idempotencyKey, idempotencyKey)))
          .limit(1);
        if (!existingIdem) return null;
        const [existingPay] = await app.db
          .select()
          .from(payments)
          .where(eq(payments.orderId, existingIdem.id))
          .limit(1);
        return {
          order: existingIdem,
          checkout: existingPay
            ? {
                gatewayOrderId: existingPay.gatewayOrderId,
                amountPaise: existingPay.amountPaise,
                currency: "INR",
                keyId: getPublicRazorpayKeyId(),
              }
            : null,
          repeatedFromOrderId: prev.id,
          idempotentReplay: true,
        };
      };

      const replayBefore = await fetchReplay();
      if (replayBefore) {
        return reply.code(200).send(replayBefore);
      }

      // Verify document is still retained (not deleted/expired)
      const [doc] = await app.db
        .select()
        .from(documents)
        .where(and(eq(documents.id, prev.documentId), eq(documents.userId, userId)))
        .limit(1);
      if (!doc || doc.deletedAt || doc.expiresAt.getTime() <= Date.now()) {
        return reply
          .code(410)
          .send({ error: "Original document has expired or been deleted; please re-upload" });
      }
      if (doc.conversionStatus !== "READY" || !doc.pageCount) {
        return reply.code(409).send({ error: "Document is not ready for printing" });
      }

      // Verify shop & printer are still active
      const [shop] = await app.db
        .select()
        .from(shops)
        .where(eq(shops.id, prev.shopId))
        .limit(1);
      if (!shop || !shop.isApproved || !shop.isAcceptingOrders) {
        return reply.code(409).send({ error: "Shop is currently not accepting orders" });
      }

      const [printer] = await app.db
        .select()
        .from(printers)
        .where(and(eq(printers.id, prev.printerId), eq(printers.shopId, shop.id)))
        .limit(1);
      if (!printer || printer.status === "DISABLED") {
        return reply.code(409).send({ error: "Selected printer is no longer available" });
      }

      const parsedConfig = printConfigSchema.safeParse(prev.printConfigJson);
      if (!parsedConfig.success) {
        return reply.code(400).send({ error: "Original print configuration is no longer valid" });
      }

      let price;
      try {
        price = calculateOrderPrice({
          docPageCount: doc.pageCount,
          config: parsedConfig.data,
          capabilities: printer.capabilitiesJson as PrinterCapabilities,
          pricing: printer.pricingJson as PrinterPricing,
          commissionBps: shop.commissionBps,
        });
      } catch (err: any) {
        return reply.code(400).send({ error: err?.message ?? "Pricing calculation failed" });
      }

      const eta = await computePrinterEta(app.db, printer.id, price.totalSheets);
      const orderCode = generateOrderCode();
      const payloadHash = hashIdempotencyPayload({
        shopId: shop.id,
        printerId: printer.id,
        documentId: doc.id,
        printConfig: parsedConfig.data,
      });

      const gwOrder = await createGatewayOrder({
        amountPaise: price.totalPaise,
        receipt: orderCode,
        notes: { orderCode, shopId: shop.id, repeatedFrom: prev.id },
      });

      try {
        const [created] = await app.db.transaction(async (tx) => {
          const [newOrder] = await tx
            .insert(orders)
            .values({
              orderCode,
              shopId: shop.id,
              printerId: printer.id,
              customerId: userId,
              documentId: doc.id,
              idempotencyKey,
              status: "PAYMENT_PENDING",
              printConfigJson: parsedConfig.data,
              priceBreakdownJson: { ...price, idempotencyPayloadHash: payloadHash },
              totalPaise: price.totalPaise,
              estimatedReadyAt: new Date(eta.estimatedReadyAt),
            })
            .returning();

          await tx.insert(payments).values({
            orderId: newOrder.id,
            gateway: "RAZORPAY",
            gatewayOrderId: gwOrder.id,
            amountPaise: price.totalPaise,
            status: "CREATED",
          });

          return [newOrder];
        });

        return reply.code(201).send({
          order: created,
          checkout: {
            gatewayOrderId: gwOrder.id,
            amountPaise: price.totalPaise,
            currency: "INR",
            keyId: getPublicRazorpayKeyId(),
          },
          eta,
          repeatedFromOrderId: prev.id,
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          const replayAfter = await fetchReplay();
          if (replayAfter) {
            return reply.code(200).send(replayAfter);
          }
        }
        throw err;
      }
    },
  );

  // POST /orders/:id/cancel-request — Instant cancel if unpaid; idempotent refund ticket if PAID/QUEUED
  app.post<{ Params: { id: string } }>(
    "/orders/:id/cancel-request",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }

      const parsed = cancelRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid cancellation reason" });
      }

      const userId = req.auth!.userId;
      const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order || order.customerId !== userId) {
        return reply.code(404).send({ error: "Order not found" });
      }

      if (order.status === "CREATED" || order.status === "PAYMENT_PENDING") {
        const cancelled = await app.db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(orders)
            .where(eq(orders.id, order.id))
            .for("update");
          if (!locked || (locked.status !== "CREATED" && locked.status !== "PAYMENT_PENDING")) {
            return null;
          }
          const [upd] = await tx
            .update(orders)
            .set({ status: "CANCELLED", updatedAt: new Date() })
            .where(eq(orders.id, locked.id))
            .returning();
          await releaseReservedPaperStock(tx, locked);
          return upd;
        });

        if (!cancelled) {
          return reply.code(409).send({ error: "Order status changed before cancellation completed" });
        }

        realtimeBus.emitToUser(userId, "ORDER_STATUS", {
          orderId: order.id,
          orderCode: order.orderCode,
          status: "CANCELLED",
        });

        return reply.send({
          cancelledImmediately: true,
          order: cancelled,
          ticket: null,
        });
      }

      if (order.status === "PAID" || order.status === "QUEUED") {
        // Idempotency guard: do not create duplicate OPEN/IN_PROGRESS refund tickets
        const [existingTicket] = await app.db
          .select()
          .from(supportTickets)
          .where(
            and(
              eq(supportTickets.orderId, order.id),
              eq(supportTickets.userId, userId),
              eq(supportTickets.category, "REFUND_REQUEST"),
              inArray(supportTickets.status, ["OPEN", "IN_PROGRESS"]),
            ),
          )
          .limit(1);

        if (existingTicket) {
          return reply.code(200).send({
            cancelledImmediately: false,
            alreadyRequested: true,
            message: "A refund request ticket is already open for this order.",
            ticket: existingTicket,
          });
        }

        const [ticket] = await app.db
          .insert(supportTickets)
          .values({
            ticketCode: makeTicketCode(),
            userId,
            orderId: order.id,
            shopId: order.shopId,
            category: "REFUND_REQUEST",
            status: "OPEN",
            subject: `Cancellation & Refund Request for ${order.orderCode}`,
            description: parsed.data.reason,
          })
          .returning();

        realtimeBus.emitToShop(order.shopId, "DISPUTE_OPENED", {
          ticketId: ticket.id,
          ticketCode: ticket.ticketCode,
          orderId: order.id,
          orderCode: order.orderCode,
        });
        realtimeBus.emitToAdmin("DISPUTE_OPENED", {
          ticketId: ticket.id,
          ticketCode: ticket.ticketCode,
          orderId: order.id,
          shopId: order.shopId,
        });

        return reply.code(202).send({
          cancelledImmediately: false,
          alreadyRequested: false,
          message: "Order is already paid; refund request ticket opened for shop/admin review.",
          ticket,
        });
      }

      return reply
        .code(409)
        .send({ error: `Order in status ${order.status} cannot be cancelled` });
    },
  );

  // GET /orders/:id/pickup-qr — Owner-only pickup QR payload (never exposed to shopkeeper/others)
  app.get<{ Params: { id: string } }>(
    "/orders/:id/pickup-qr",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }

      const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order) {
        return reply.code(404).send({ error: "Order not found" });
      }
      if (order.customerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const collectible = new Set(["PAID", "QUEUED", "PRINTING", "READY"]);
      if (!collectible.has(order.status)) {
        return reply
          .code(409)
          .send({ error: `Pickup QR is unavailable for order in status ${order.status}` });
      }

      const breakdown = (order.priceBreakdownJson ?? {}) as { sealedPickupPin?: unknown };
      const pickupPin = decryptPickupPin(breakdown.sealedPickupPin);
      if (!pickupPin) {
        return reply.code(409).send({ error: "Pickup PIN not yet generated for this order" });
      }

      return reply.send({
        orderId: order.id,
        orderCode: order.orderCode,
        dailyTokenNo: order.dailyTokenNo,
        status: order.status,
        pickupPin,
        qrPayload: `PF-PICKUP:${order.id}:${pickupPin}`,
      });
    },
  );

  // POST /support/tickets — Customer/shopkeeper creates a support or dispute ticket
  app.post("/support/tickets", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = createTicketSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid ticket payload", details: parsed.error.flatten() });
    }

    const userId = req.auth!.userId;
    let resolvedShopId = parsed.data.shopId ?? null;

    if (parsed.data.orderId) {
      const [ord] = await app.db
        .select({ id: orders.id, customerId: orders.customerId, shopId: orders.shopId })
        .from(orders)
        .where(eq(orders.id, parsed.data.orderId))
        .limit(1);
      if (!ord) {
        return reply.code(404).send({ error: "Referenced order not found" });
      }
      if (ord.customerId !== userId && req.auth!.role !== "SUPER_ADMIN") {
        return reply.code(403).send({ error: "Forbidden: order does not belong to you" });
      }
      resolvedShopId = ord.shopId;
    } else if (resolvedShopId) {
      const [sh] = await app.db
        .select({ id: shops.id })
        .from(shops)
        .where(eq(shops.id, resolvedShopId))
        .limit(1);
      if (!sh) {
        return reply.code(404).send({ error: "Referenced shop not found" });
      }
    }

    const [ticket] = await app.db
      .insert(supportTickets)
      .values({
        ticketCode: makeTicketCode(),
        userId,
        orderId: parsed.data.orderId ?? null,
        shopId: resolvedShopId,
        category: parsed.data.category,
        status: "OPEN",
        subject: parsed.data.subject,
        description: parsed.data.description,
      })
      .returning();

    realtimeBus.emitToAdmin("TICKET_CREATED", {
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      category: ticket.category,
    });
    if (resolvedShopId) {
      realtimeBus.emitToShop(resolvedShopId, "TICKET_CREATED", {
        ticketId: ticket.id,
        ticketCode: ticket.ticketCode,
        category: ticket.category,
      });
    }

    await publishNotification(app.db, {
      userId,
      type: "TICKET_CREATED",
      title: `Support Ticket ${ticket.ticketCode} Opened`,
      body: ticket.subject,
      data: { ticketId: ticket.id, ticketCode: ticket.ticketCode },
    });

    return reply.code(201).send({ ticket });
  });

  // GET /support/tickets/mine — Caller's support & refund tickets
  app.get("/support/tickets/mine", { preHandler: [requireAuth] }, async (req, reply) => {
    const rows = await app.db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.userId, req.auth!.userId))
      .orderBy(desc(supportTickets.createdAt))
      .limit(50);
    return reply.send({ tickets: rows });
  });
}
