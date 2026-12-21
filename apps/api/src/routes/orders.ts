import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  auditLogs,
  documents,
  ledgerEntries,
  orders,
  payments,
  printers,
  refunds,
  shops,
} from "@printflow/db";
import { env } from "../config/env.ts";
import {
  decryptPickupPin,
  generateOrderCode,
  hashIdempotencyPayload,
  reconcileStaleOrders,
  settleOrderPayment,
  verifyPickupPin,
} from "../lib/orderState.ts";
import {
  calculateOrderPrice,
  printConfigSchema,
  type PriceCalculation,
  type PrinterCapabilities,
  type PrinterPricing,
} from "../lib/pricing.ts";
import {
  createGatewayOrder,
  fetchGatewayOrderPayments,
  createGatewayRefund,
  getPublicRazorpayKeyId,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from "../lib/razorpay.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const uuidSchema = z.string().uuid();

const createOrderSchema = z.object({
  shopId: z.string().uuid(),
  printerId: z.string().uuid(),
  documentId: z.string().uuid(),
  printConfig: printConfigSchema,
});

const verifyPaymentSchema = z.object({
  razorpayOrderId: z.string().min(5).max(120),
  razorpayPaymentId: z.string().min(5).max(120),
  razorpaySignature: z.string().min(16).max(256),
});

const collectOrderSchema = z.object({
  pickupPin: z.string().regex(/^\d{4}$/, "pickupPin must be a 4-digit number"),
});

const refundOrderSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});

function sanitizeOrderForClient(
  order: typeof orders.$inferSelect,
  includePickupPin: boolean,
) {
  const rawConfig = (order.printConfigJson ?? {}) as Record<string, unknown>;
  const { _pickupPinEnc, _idempotencyPayloadHash, ...cleanPrintConfig } = rawConfig;

  return {
    id: order.id,
    orderCode: order.orderCode,
    shopId: order.shopId,
    printerId: order.printerId,
    customerId: order.customerId,
    documentId: order.documentId,
    dailyTokenNo: order.dailyTokenNo,
    status: order.status,
    printConfig: cleanPrintConfig,
    priceBreakdown: order.priceBreakdownJson,
    totalPaise: order.totalPaise,
    paidAt: order.paidAt,
    collectedAt: order.collectedAt,
    createdAt: order.createdAt,
    ...(includePickupPin ? { pickupPin: decryptPickupPin(_pickupPinEnc) } : {}),
  };
}

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

const REFUNDABLE_STATUSES = new Set(["PAID", "QUEUED", "PRINTING", "READY", "FAILED"]);
const COLLECTABLE_STATUSES = new Set(["QUEUED", "PRINTING", "READY"]);

export async function orderRoutes(app: FastifyInstance) {
  // POST /orders — Server-Side Pricing + Mandatory Idempotency-Key + Payload Fingerprint Guard
  app.post("/orders", { preHandler: [requireAuth] }, async (req, reply) => {
    const rawKey = req.headers["idempotency-key"];
    const idempotencyKey = typeof rawKey === "string" ? rawKey.trim() : "";
    if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      return reply.status(400).send({
        error: "Idempotency-Key header is required (8 to 128 characters)",
      });
    }

    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid order request",
        details: parsed.error.flatten(),
      });
    }

    const customerId = req.auth!.userId;
    const payloadHash = hashIdempotencyPayload(parsed.data);

    // Fast path: return existing order for this (customerId, idempotencyKey) if payload matches
    const [existingOrder] = await app.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, idempotencyKey)),
      )
      .limit(1);

    if (existingOrder) {
      const existingCfg = (existingOrder.printConfigJson ?? {}) as Record<string, unknown>;
      if (
        typeof existingCfg._idempotencyPayloadHash === "string" &&
        existingCfg._idempotencyPayloadHash !== payloadHash
      ) {
        return reply.status(409).send({
          error: "Idempotency-Key was already used with a different order payload",
        });
      }

      const [existingPayment] = await app.db
        .select()
        .from(payments)
        .where(eq(payments.orderId, existingOrder.id))
        .limit(1);
      return reply.status(200).send({
        idempotentReplay: true,
        order: sanitizeOrderForClient(existingOrder, true),
        checkout: existingPayment
          ? {
              gateway: existingPayment.gateway,
              keyId: getPublicRazorpayKeyId(),
              gatewayOrderId: existingPayment.gatewayOrderId,
              amountPaise: existingPayment.amountPaise,
              currency: "INR",
            }
          : null,
      });
    }

    const { shopId, printerId, documentId, printConfig } = parsed.data;

    const [doc] = await app.db
      .select()
      .from(documents)
      .where(eq(documents.id, documentId))
      .limit(1);

    if (!doc) return reply.status(404).send({ error: "Document not found" });
    if (doc.userId !== customerId) {
      return reply.status(403).send({ error: "Forbidden: document belongs to another user" });
    }
    if (doc.deletedAt || doc.expiresAt <= new Date()) {
      return reply.status(410).send({ error: "Document has expired or been deleted" });
    }
    if (doc.conversionStatus !== "READY" || !doc.convertedPdfS3Key || !doc.pageCount) {
      return reply.status(409).send({
        error: "Document is not ready for printing yet",
        conversionStatus: doc.conversionStatus,
      });
    }

    const [shop] = await app.db
      .select()
      .from(shops)
      .where(eq(shops.id, shopId))
      .limit(1);

    if (!shop || !shop.isApproved) {
      return reply.status(404).send({ error: "Shop not found or not approved" });
    }
    if (!shop.isAcceptingOrders) {
      return reply.status(409).send({ error: "Shop is currently paused and not accepting orders" });
    }

    const [printer] = await app.db
      .select()
      .from(printers)
      .where(and(eq(printers.id, printerId), eq(printers.shopId, shopId)))
      .limit(1);

    if (!printer) {
      return reply.status(404).send({ error: "Printer not found at this shop" });
    }
    if (printer.status === "DISABLED") {
      return reply.status(409).send({ error: "Selected printer is disabled" });
    }

    let priceCalc: PriceCalculation;
    try {
      priceCalc = calculateOrderPrice({
        docPageCount: doc.pageCount,
        config: printConfig,
        capabilities: printer.capabilitiesJson as PrinterCapabilities,
        pricing: printer.pricingJson as PrinterPricing,
        commissionBps: shop.commissionBps,
      });
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : "Invalid print configuration",
      });
    }

    const orderCode = generateOrderCode();
    const gwOrder = await createGatewayOrder({
      amountPaise: priceCalc.totalPaise,
      receipt: orderCode,
      notes: { shopId, customerId, orderCode },
    });

    try {
      const created = await app.db.transaction(async (tx) => {
        // Atomic row-level lock on printer to prevent paper stock overselling under concurrency
        const [lockedPrinter] = await tx
          .select()
          .from(printers)
          .where(and(eq(printers.id, printerId), eq(printers.shopId, shopId)))
          .for("update");

        if (!lockedPrinter || lockedPrinter.status === "DISABLED") {
          const err = new Error("Selected printer is no longer available") as Error & {
            statusCode?: number;
          };
          err.statusCode = 409;
          throw err;
        }

        let reservedSheets = 0;
        if (lockedPrinter.paperStockRemaining !== null) {
          if (lockedPrinter.paperStockRemaining < priceCalc.totalSheets) {
            const err = new Error(
              `Insufficient paper stock: only ${lockedPrinter.paperStockRemaining} sheet(s) left on this printer, but your order needs ${priceCalc.totalSheets}.`,
            ) as Error & { statusCode?: number };
            err.statusCode = 409;
            throw err;
          }
          const nextStock = lockedPrinter.paperStockRemaining - priceCalc.totalSheets;
          reservedSheets = priceCalc.totalSheets;
          await tx
            .update(printers)
            .set({
              paperStockRemaining: nextStock,
              status: nextStock === 0 ? "PAPER_OUT" : lockedPrinter.status,
              updatedAt: new Date(),
            })
            .where(eq(printers.id, printerId));
        }

        const [newOrder] = await tx
          .insert(orders)
          .values({
            orderCode,
            shopId,
            printerId,
            customerId,
            documentId,
            idempotencyKey,
            status: "PAYMENT_PENDING",
            printConfigJson: {
              ...printConfig,
              _idempotencyPayloadHash: payloadHash,
              _reservedSheets: reservedSheets,
              _paperReleased: false,
            },
            priceBreakdownJson: priceCalc,
            totalPaise: priceCalc.totalPaise,
          })
          .returning();

        const [newPayment] = await tx
          .insert(payments)
          .values({
            orderId: newOrder.id,
            gateway: "RAZORPAY",
            gatewayOrderId: gwOrder.id,
            amountPaise: priceCalc.totalPaise,
            status: "CREATED",
          })
          .returning();

        return { order: newOrder, payment: newPayment };
      });

      return reply.status(201).send({
        idempotentReplay: false,
        order: sanitizeOrderForClient(created.order, true),
        checkout: {
          gateway: created.payment.gateway,
          keyId: getPublicRazorpayKeyId(),
          gatewayOrderId: created.payment.gatewayOrderId,
          amountPaise: created.payment.amountPaise,
          currency: "INR",
        },
      });
    } catch (err) {
      if (err instanceof Error && (err as Error & { statusCode?: number }).statusCode === 409) {
        return reply.status(409).send({ error: err.message });
      }
      if (getPgErrorCode(err) === "23505") {
        const [winner] = await app.db
          .select()
          .from(orders)
          .where(
            and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, idempotencyKey)),
          )
          .limit(1);
        if (winner) {
          const winnerCfg = (winner.printConfigJson ?? {}) as Record<string, unknown>;
          if (
            typeof winnerCfg._idempotencyPayloadHash === "string" &&
            winnerCfg._idempotencyPayloadHash !== payloadHash
          ) {
            return reply.status(409).send({
              error: "Idempotency-Key was already used with a different order payload",
            });
          }
          const [winnerPayment] = await app.db
            .select()
            .from(payments)
            .where(eq(payments.orderId, winner.id))
            .limit(1);
          return reply.status(200).send({
            idempotentReplay: true,
            order: sanitizeOrderForClient(winner, true),
            checkout: winnerPayment
              ? {
                  gateway: winnerPayment.gateway,
                  keyId: getPublicRazorpayKeyId(),
                  gatewayOrderId: winnerPayment.gatewayOrderId,
                  amountPaise: winnerPayment.amountPaise,
                  currency: "INR",
                }
              : null,
          });
        }
      }
      throw err;
    }
  });

  // POST /orders/:id/verify-payment — Layer 1 Client HMAC Verification
  app.post("/orders/:id/verify-payment", { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!uuidSchema.safeParse(id).success) {
      return reply.status(400).send({ error: "Invalid order ID" });
    }
    const parsed = verifyPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid payment verification payload",
        details: parsed.error.flatten(),
      });
    }

    const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
    if (!order) return reply.status(404).send({ error: "Order not found" });
    if (order.customerId !== req.auth!.userId) {
      return reply.status(403).send({ error: "Forbidden" });
    }

    const [payment] = await app.db
      .select()
      .from(payments)
      .where(eq(payments.orderId, order.id))
      .limit(1);

    if (!payment || payment.gatewayOrderId !== parsed.data.razorpayOrderId) {
      return reply.status(400).send({ error: "Gateway order ID mismatch" });
    }

    const valid = verifyCheckoutSignature({
      gatewayOrderId: parsed.data.razorpayOrderId,
      gatewayPaymentId: parsed.data.razorpayPaymentId,
      signature: parsed.data.razorpaySignature,
    });
    if (!valid) {
      return reply.status(401).send({ error: "Invalid Razorpay payment signature" });
    }

    const settled = await settleOrderPayment(app.db, {
      gatewayOrderId: parsed.data.razorpayOrderId,
      gatewayPaymentId: parsed.data.razorpayPaymentId,
      amountPaise: order.totalPaise,
      source: "CLIENT_VERIFY",
    });

    if (settled.status === "LATE_PAYMENT_NEEDS_REFUND") {
      return reply.status(409).send({
        error: "Order expired before payment completed; payment recorded for automatic refund",
      });
    }

    return reply.send({
      verified: true,
      alreadySettled: settled.status === "ALREADY_SETTLED",
      orderStatus: settled.orderStatus,
      dailyTokenNo: settled.dailyTokenNo,
      pickupPin: settled.pickupPin,
    });
  });


  // POST /orders/:id/check-payment — Customer-callable instant Razorpay reconciliation
  // Solves "money deducted in UPI app, browser closed, still showing PAYMENT_PENDING"
  app.post(
    "/orders/:id/check-payment",
    {
      preHandler: [requireAuth],
      config: { rateLimit: { max: 12, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!uuidSchema.safeParse(id).success) {
        return reply.status(400).send({ error: "Invalid order ID" });
      }

      const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order) return reply.status(404).send({ error: "Order not found" });
      if (order.customerId !== req.auth!.userId && req.auth!.role !== "SUPER_ADMIN") {
        return reply.status(403).send({ error: "Forbidden" });
      }

      if (order.status !== "PAYMENT_PENDING" && order.status !== "CREATED") {
        return reply.send({
          reconciled: false,
          orderStatus: order.status,
          dailyTokenNo: order.dailyTokenNo,
          order: sanitizeOrderForClient(order, order.customerId === req.auth!.userId),
        });
      }

      const [payment] = await app.db
        .select()
        .from(payments)
        .where(eq(payments.orderId, order.id))
        .limit(1);

      if (!payment) {
        return reply.status(404).send({ error: "Payment record not found" });
      }

      const gatewayPayments = await fetchGatewayOrderPayments(payment.gatewayOrderId);
      const captured = gatewayPayments.find((p) => p.status === "captured");

      if (!captured) {
        return reply.send({
          reconciled: false,
          orderStatus: order.status,
          message: "Payment not yet confirmed by Razorpay. If money was debited, retry in 10 seconds.",
        });
      }

      const settled = await settleOrderPayment(app.db, {
        gatewayOrderId: payment.gatewayOrderId,
        gatewayPaymentId: captured.id,
        amountPaise: captured.amount,
        method: captured.method,
        rawWebhookJson: captured,
        source: "RECONCILE",
      });

      if (settled.status === "LATE_PAYMENT_NEEDS_REFUND") {
        return reply.status(409).send({
          error: "Order expired before payment completed; payment recorded for automatic refund",
        });
      }

      return reply.send({
        reconciled: settled.status === "SETTLED",
        alreadySettled: settled.status === "ALREADY_SETTLED",
        orderStatus: settled.orderStatus,
        dailyTokenNo: settled.dailyTokenNo,
        pickupPin: order.customerId === req.auth!.userId ? settled.pickupPin : undefined,
      });
    },
  );

  // GET /orders/:id — Customer (with pickupPin) or Shop Owner / Admin (without pickupPin)
  app.get("/orders/:id", { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!uuidSchema.safeParse(id).success) {
      return reply.status(400).send({ error: "Invalid order ID" });
    }

    const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
    if (!order) return reply.status(404).send({ error: "Order not found" });

    const isCustomerOwner = order.customerId === req.auth!.userId;
    const isAdmin = req.auth!.role === "SUPER_ADMIN";
    let isShopOwner = false;

    if (!isCustomerOwner && !isAdmin && req.auth!.role === "SHOPKEEPER") {
      const [shop] = await app.db
        .select({ ownerId: shops.ownerId })
        .from(shops)
        .where(eq(shops.id, order.shopId))
        .limit(1);
      isShopOwner = shop?.ownerId === req.auth!.userId;
    }

    if (!isCustomerOwner && !isShopOwner && !isAdmin) {
      return reply.status(403).send({ error: "Forbidden" });
    }

    return reply.send({
      order: sanitizeOrderForClient(order, isCustomerOwner),
    });
  });

  // POST /orders/:id/collect — Transactional FOR UPDATE + PIN Brute-Force Rate Limit
  app.post(
    "/orders/:id/collect",
    {
      preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")],
      config: {
        rateLimit: {
          max: env.NODE_ENV === "test" ? 100 : 10,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!uuidSchema.safeParse(id).success) {
        return reply.status(400).send({ error: "Invalid order ID" });
      }
      const parsed = collectOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: "Valid 4-digit pickupPin is required" });
      }

      const result = await app.db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, id))
          .for("update");

        if (!order) return { code: 404 as const, error: "Order not found" };

        if (req.auth!.role !== "SUPER_ADMIN") {
          const [shop] = await tx
            .select({ ownerId: shops.ownerId })
            .from(shops)
            .where(eq(shops.id, order.shopId))
            .limit(1);
          if (!shop || shop.ownerId !== req.auth!.userId) {
            return { code: 403 as const, error: "Forbidden: not your shop's order" };
          }
        }

        if (!COLLECTABLE_STATUSES.has(order.status)) {
          return {
            code: 409 as const,
            error: `Order cannot be collected in status ${order.status}`,
          };
        }

        if (!verifyPickupPin(order.id, parsed.data.pickupPin, order.pickupPinHash)) {
          return { code: 403 as const, error: "Invalid 4-digit pickup PIN" };
        }

        const [updated] = await tx
          .update(orders)
          .set({ status: "COLLECTED", collectedAt: new Date(), updatedAt: new Date() })
          .where(eq(orders.id, order.id))
          .returning();

        return { code: 200 as const, order: updated };
      });

      if (result.code !== 200) {
        return reply.status(result.code).send({ error: result.error });
      }

      return reply.send({
        collected: true,
        order: sanitizeOrderForClient(result.order, false),
      });
    },
  );

  // POST /orders/:id/refund — Shop Owner or Super Admin full refund + append-only ledger reversal
  app.post(
    "/orders/:id/refund",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!uuidSchema.safeParse(id).success) {
        return reply.status(400).send({ error: "Invalid order ID" });
      }
      const parsed = refundOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: "Refund reason (3-300 chars) is required" });
      }

      const [orderCheck] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!orderCheck) return reply.status(404).send({ error: "Order not found" });

      if (req.auth!.role !== "SUPER_ADMIN") {
        const [shop] = await app.db
          .select({ ownerId: shops.ownerId })
          .from(shops)
          .where(eq(shops.id, orderCheck.shopId))
          .limit(1);
        if (!shop || shop.ownerId !== req.auth!.userId) {
          return reply.status(403).send({ error: "Forbidden: not your shop's order" });
        }
      }

      const result = await app.db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, id))
          .for("update");

        if (!order) return { error: "NOT_FOUND" as const };
        if (!REFUNDABLE_STATUSES.has(order.status)) {
          return { error: "NOT_REFUNDABLE" as const, status: order.status };
        }

        const [payment] = await tx
          .select()
          .from(payments)
          .where(eq(payments.orderId, order.id))
          .for("update");

        if (!payment || payment.status !== "CAPTURED" || !payment.gatewayPaymentId) {
          return { error: "NO_CAPTURED_PAYMENT" as const };
        }

        const gwRefund = await createGatewayRefund({
          gatewayPaymentId: payment.gatewayPaymentId,
          amountPaise: order.totalPaise,
          reason: parsed.data.reason,
        });

        const now = new Date();
        const [refundRow] = await tx
          .insert(refunds)
          .values({
            orderId: order.id,
            paymentId: payment.id,
            gatewayRefundId: gwRefund.id,
            amountPaise: order.totalPaise,
            reason: parsed.data.reason,
            status: "PROCESSED",
            initiatedBy: req.auth!.userId,
            processedAt: now,
          })
          .returning();

        await tx
          .update(orders)
          .set({ status: "REFUNDED", updatedAt: now })
          .where(eq(orders.id, order.id));

        await tx
          .update(payments)
          .set({ status: "REFUNDED", updatedAt: now })
          .where(eq(payments.id, payment.id));

        const breakdown = (order.priceBreakdownJson ?? {}) as {
          shopNetPaise?: number;
        };
        const shopNetPaise = Number(breakdown.shopNetPaise ?? order.totalPaise);

        await tx.insert(ledgerEntries).values({
          shopId: order.shopId,
          orderId: order.id,
          type: "REFUND_DEBIT",
          amountPaise: -shopNetPaise,
          note: `Refund ${gwRefund.id} for ${order.orderCode} (customer refund ${order.totalPaise} paise): ${parsed.data.reason}`,
        });

        await tx.insert(auditLogs).values({
          actorId: req.auth!.userId,
          actorRole: req.auth!.role,
          action: "ORDER_REFUNDED",
          targetType: "ORDER",
          targetId: order.id,
          metadataJson: {
            gatewayRefundId: gwRefund.id,
            amountPaise: order.totalPaise,
            reason: parsed.data.reason,
          },
          ipAddress: req.ip,
        });

        return { ok: true as const, refund: refundRow };
      });

      if ("error" in result) {
        if (result.error === "NOT_FOUND") return reply.status(404).send({ error: "Order not found" });
        return reply.status(409).send({
          error: `Order cannot be refunded (${result.error})`,
        });
      }

      return reply.send({ refunded: true, refund: result.refund });
    },
  );

  // GET /shops/:shopId/ledger — Append-Only Integer-Paise Shop Ledger
  app.get(
    "/shops/:shopId/ledger",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params as { shopId: string };
      if (!uuidSchema.safeParse(shopId).success) {
        return reply.status(400).send({ error: "Invalid shop ID" });
      }
      if (req.auth!.role !== "SUPER_ADMIN") {
        const [shop] = await app.db
          .select({ ownerId: shops.ownerId })
          .from(shops)
          .where(eq(shops.id, shopId))
          .limit(1);
        if (!shop || shop.ownerId !== req.auth!.userId) {
          return reply.status(403).send({ error: "Forbidden" });
        }
      }

      const entries = await app.db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.shopId, shopId))
        .orderBy(desc(ledgerEntries.createdAt))
        .limit(100);

      const [sumRow] = await app.db
        .select({
          netBalancePaise: sql<number>`COALESCE(SUM(${ledgerEntries.amountPaise}), 0)::int`,
        })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.shopId, shopId));

      return reply.send({
        shopId,
        netBalancePaise: sumRow?.netBalancePaise ?? 0,
        entries,
      });
    },
  );

  // POST /admin/reconcile-payments — Trigger Layer 3 Reconciliation On Demand
  app.post(
    "/admin/reconcile-payments",
    { preHandler: [requireAuth, requireRole("SUPER_ADMIN")] },
    async (_req, reply) => {
      const summary = await reconcileStaleOrders(app.db, { minAgeSeconds: 60 });
      return reply.send(summary);
    },
  );

  // Scoped raw-body plugin for POST /webhooks/razorpay (Layer 2 Idempotent Webhook)
  await app.register(async function razorpayWebhookPlugin(scope) {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_req, body, done) => {
        done(null, body);
      },
    );

    scope.post("/webhooks/razorpay", async (req, reply) => {
      const rawBody = req.body as Buffer;
      const signature = String(req.headers["x-razorpay-signature"] ?? "");

      if (!Buffer.isBuffer(rawBody) || !verifyWebhookSignature(rawBody, signature)) {
        return reply.status(401).send({ error: "Invalid Razorpay webhook signature" });
      }

      let payload: {
        event?: string;
        payload?: {
          payment?: {
            entity?: {
              id?: string;
              order_id?: string;
              amount?: number;
              method?: string;
            };
          };
        };
      };

      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return reply.status(400).send({ error: "Malformed JSON webhook body" });
      }

      const event = payload.event ?? "";
      const paymentEntity = payload.payload?.payment?.entity;

      if (event === "payment.captured" && paymentEntity?.order_id && paymentEntity?.id) {
        const res = await settleOrderPayment(app.db, {
          gatewayOrderId: paymentEntity.order_id,
          gatewayPaymentId: paymentEntity.id,
          amountPaise: paymentEntity.amount,
          method: paymentEntity.method,
          rawWebhookJson: payload,
          source: "WEBHOOK",
        });

        if (res.status === "AMOUNT_MISMATCH") {
          return reply.status(400).send({ error: "Captured amount does not match order total" });
        }

        return reply.send({ received: true, result: res.status });
      }

      if (event === "payment.failed" && paymentEntity?.order_id) {
        await app.db
          .update(payments)
          .set({
            status: "FAILED",
            rawWebhookJson: payload,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(payments.gatewayOrderId, paymentEntity.order_id),
              eq(payments.status, "CREATED"),
            ),
          );
        return reply.send({ received: true, result: "MARKED_FAILED" });
      }

      return reply.send({ received: true, ignoredEvent: event });
    });
  });
}
