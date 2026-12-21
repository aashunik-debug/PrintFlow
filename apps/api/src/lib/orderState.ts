import crypto from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import {
  auditLogs,
  ledgerEntries,
  orders,
  payments,
  printers,
  printJobs,
  type createDb,
} from "@printflow/db";
import { env } from "../config/env.ts";
import { fetchGatewayOrderPayments } from "./razorpay.ts";

type Db = ReturnType<typeof createDb>["db"];

const PIN_ENC_KEY = crypto
  .createHash("sha256")
  .update(`${env.JWT_ACCESS_SECRET}:pickup-pin-v1`)
  .digest();

export function getIstDateString(date = new Date()): string {
  const istMs = date.getTime() + 330 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

export function generateOrderCode(): string {
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `PF-${rand}`;
}

export function generatePickupPin(): string {
  return String(crypto.randomInt(1000, 10000));
}

export function hashPickupPin(orderId: string, pin: string): string {
  return crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update(`${orderId}:${pin}`)
    .digest("hex");
}

export function verifyPickupPin(orderId: string, pin: string, storedHash: string | null): boolean {
  if (!storedHash || !/^\d{4}$/.test(pin)) return false;
  const computed = hashPickupPin(orderId, pin);
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(storedHash, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function encryptPickupPin(pin: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", PIN_ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(pin, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}.${tag.toString("hex")}.${enc.toString("hex")}`;
}

export function decryptPickupPin(sealed: unknown): string | null {
  if (typeof sealed !== "string") return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], "hex");
    const tag = Buffer.from(parts[1], "hex");
    const enc = Buffer.from(parts[2], "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", PIN_ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function hashIdempotencyPayload(payload: {
  shopId: string;
  printerId: string;
  documentId: string;
  printConfig: {
    colorMode: string;
    duplex: boolean;
    copies: number;
    paperSize: string;
    pageRange: string;
  };
}): string {
  const canonical = JSON.stringify({
    shopId: payload.shopId,
    printerId: payload.printerId,
    documentId: payload.documentId,
    colorMode: payload.printConfig.colorMode,
    duplex: payload.printConfig.duplex,
    copies: payload.printConfig.copies,
    paperSize: payload.printConfig.paperSize,
    pageRange: payload.printConfig.pageRange.trim().toUpperCase(),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export interface SettlePaymentResult {
  status:
    | "SETTLED"
    | "ALREADY_SETTLED"
    | "AMOUNT_MISMATCH"
    | "LATE_PAYMENT_NEEDS_REFUND"
    | "NOT_FOUND";
  dailyTokenNo?: number | null;
  pickupPin?: string | null;
  orderStatus?: string;
}

const ALREADY_PAID_STATUSES = new Set([
  "PAID",
  "QUEUED",
  "PRINTING",
  "READY",
  "COLLECTED",
  "REFUNDED",
]);

export async function settleOrderPayment(
  db: Db,
  params: {
    gatewayOrderId: string;
    gatewayPaymentId: string;
    amountPaise?: number;
    method?: string;
    rawWebhookJson?: unknown;
    source: "CLIENT_VERIFY" | "WEBHOOK" | "RECONCILE";
  },
): Promise<SettlePaymentResult> {
  return db.transaction(async (tx) => {
    const [payment] = await tx
      .select()
      .from(payments)
      .where(eq(payments.gatewayOrderId, params.gatewayOrderId))
      .for("update");

    if (!payment) {
      return { status: "NOT_FOUND" };
    }

    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, payment.orderId))
      .for("update");

    if (!order) {
      return { status: "NOT_FOUND" };
    }

    if (
      params.amountPaise !== undefined &&
      params.amountPaise !== order.totalPaise
    ) {
      return { status: "AMOUNT_MISMATCH" };
    }

    if (ALREADY_PAID_STATUSES.has(order.status) || payment.status === "CAPTURED") {
      const cfg = (order.printConfigJson ?? {}) as Record<string, unknown>;
      return {
        status: "ALREADY_SETTLED",
        dailyTokenNo: order.dailyTokenNo,
        pickupPin: decryptPickupPin(cfg._pickupPinEnc),
        orderStatus: order.status,
      };
    }

    // Late UPI capture on an already CANCELLED/FAILED order: record gatewayPaymentId & audit alert!
    if (order.status === "CANCELLED" || order.status === "FAILED") {
      const now = new Date();
      await tx
        .update(payments)
        .set({
          gatewayPaymentId: params.gatewayPaymentId,
          status: "CAPTURED",
          method: params.method ?? payment.method ?? "upi",
          rawWebhookJson: params.rawWebhookJson ?? payment.rawWebhookJson,
          updatedAt: now,
        })
        .where(eq(payments.id, payment.id));

      await tx.insert(auditLogs).values({
        actorId: null,
        actorRole: null,
        action: "LATE_PAYMENT_CONFLICT",
        targetType: "ORDER",
        targetId: order.id,
        metadataJson: {
          orderStatus: order.status,
          gatewayOrderId: params.gatewayOrderId,
          gatewayPaymentId: params.gatewayPaymentId,
          amountPaise: params.amountPaise ?? order.totalPaise,
          source: params.source,
        },
      });

      return { status: "LATE_PAYMENT_NEEDS_REFUND", orderStatus: order.status };
    }

    // Atomic row-locked daily token increment in IST (Bug 02 defense)
    const istDate = getIstDateString();
    const tokenResult = await tx.execute(sql`
      INSERT INTO shop_daily_counters (shop_id, counter_date, last_token_no)
      VALUES (${order.shopId}, ${istDate}::date, 1)
      ON CONFLICT (shop_id, counter_date)
      DO UPDATE SET last_token_no = shop_daily_counters.last_token_no + 1
      RETURNING last_token_no
    `);
    const dailyTokenNo = Number(
      (tokenResult.rows[0] as { last_token_no: number | string }).last_token_no,
    );

    const pickupPin = generatePickupPin();
    const pickupPinHash = hashPickupPin(order.id, pickupPin);
    const updatedConfig = {
      ...((order.printConfigJson ?? {}) as Record<string, unknown>),
      _pickupPinEnc: encryptPickupPin(pickupPin),
    };

    const now = new Date();
    await tx
      .update(payments)
      .set({
        gatewayPaymentId: params.gatewayPaymentId,
        status: "CAPTURED",
        method: params.method ?? payment.method ?? "upi",
        rawWebhookJson: params.rawWebhookJson ?? payment.rawWebhookJson,
        reconciledAt: params.source === "RECONCILE" ? now : payment.reconciledAt,
        updatedAt: now,
      })
      .where(eq(payments.id, payment.id));

    await tx
      .update(orders)
      .set({
        status: "QUEUED",
        dailyTokenNo,
        pickupPinHash,
        printConfigJson: updatedConfig,
        paidAt: now,
        updatedAt: now,
      })
      .where(eq(orders.id, order.id));

    await tx
      .insert(printJobs)
      .values({
        orderId: order.id,
        printerId: order.printerId,
        attemptNo: 1,
        status: "DISPATCHED",
      })
      .onConflictDoNothing();

    const breakdown = (order.priceBreakdownJson ?? {}) as {
      platformFeePaise?: number;
      shopNetPaise?: number;
    };
    const platformFeePaise = Number(breakdown.platformFeePaise ?? 0);

    await tx.insert(ledgerEntries).values({
      shopId: order.shopId,
      orderId: order.id,
      type: "ORDER_CREDIT",
      amountPaise: order.totalPaise,
      note: `Order ${order.orderCode} captured (${params.source})`,
    });

    if (platformFeePaise > 0) {
      await tx.insert(ledgerEntries).values({
        shopId: order.shopId,
        orderId: order.id,
        type: "PLATFORM_FEE_DEBIT",
        amountPaise: -platformFeePaise,
        note: `Platform fee for ${order.orderCode}`,
      });
    }

    return {
      status: "SETTLED",
      dailyTokenNo,
      pickupPin,
      orderStatus: "QUEUED",
    };
  });
}


export async function releaseReservedPaperStock(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  order: { id: string; printerId: string; printConfigJson: unknown },
): Promise<boolean> {
  const cfg = (order.printConfigJson ?? {}) as Record<string, unknown>;
  const reservedSheets = Number(cfg._reservedSheets ?? 0);
  if (!Number.isInteger(reservedSheets) || reservedSheets <= 0 || cfg._paperReleased === true) {
    return false;
  }

  await tx
    .update(printers)
    .set({
      paperStockRemaining: sql`CASE WHEN ${printers.paperStockRemaining} IS NULL THEN NULL ELSE ${printers.paperStockRemaining} + ${reservedSheets} END`,
      status: sql`CASE WHEN ${printers.status} = 'PAPER_OUT' THEN 'ONLINE' ELSE ${printers.status} END`,
      updatedAt: new Date(),
    })
    .where(eq(printers.id, order.printerId));

  await tx
    .update(orders)
    .set({
      printConfigJson: { ...cfg, _paperReleased: true },
      updatedAt: new Date(),
    })
    .where(eq(orders.id, order.id));

  return true;
}

export async function reconcileStaleOrders(
  db: Db,
  options: { minAgeSeconds?: number; expireAfterMinutes?: number } = {},
): Promise<{ checked: number; reconciled: number; expired: number; failed: number }> {
  const minAgeSeconds = options.minAgeSeconds ?? 60;
  const expireAfterMinutes = options.expireAfterMinutes ?? 30;
  const now = Date.now();
  const minCutoff = new Date(now - minAgeSeconds * 1000);
  const expireCutoff = new Date(now - expireAfterMinutes * 60 * 1000);

  const staleOrders = await db
    .select()
    .from(orders)
    .where(and(eq(orders.status, "PAYMENT_PENDING"), lte(orders.createdAt, minCutoff)))
    .limit(50);

  let reconciled = 0;
  let expired = 0;
  let failed = 0;

  for (const order of staleOrders) {
    try {
      const [payment] = await db
        .select()
        .from(payments)
        .where(eq(payments.orderId, order.id))
        .limit(1);

      if (!payment) continue;

      const gatewayPayments = await fetchGatewayOrderPayments(payment.gatewayOrderId);
      const captured = gatewayPayments.find((p) => p.status === "captured");

      if (captured) {
        const res = await settleOrderPayment(db, {
          gatewayOrderId: payment.gatewayOrderId,
          gatewayPaymentId: captured.id,
          amountPaise: captured.amount,
          method: captured.method,
          rawWebhookJson: captured,
          source: "RECONCILE",
        });
        if (res.status === "SETTLED") {
          reconciled++;
        }
        continue;
      }

      if (order.createdAt <= expireCutoff) {
        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(orders)
            .where(eq(orders.id, order.id))
            .for("update");
          if (!locked || locked.status !== "PAYMENT_PENDING") return;
          await tx
            .update(orders)
            .set({ status: "CANCELLED", updatedAt: new Date() })
            .where(eq(orders.id, order.id));
          await tx
            .update(payments)
            .set({ status: "FAILED", reconciledAt: new Date(), updatedAt: new Date() })
            .where(eq(payments.id, payment.id));
          await releaseReservedPaperStock(tx, locked);
        });
        expired++;
      }
    } catch {
      failed++;
    }
  }

  return { checked: staleOrders.length, reconciled, expired, failed };
}
