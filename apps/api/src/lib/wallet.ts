import crypto from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import {
  ledgerEntries,
  orders,
  payments,
  platformSettings,
  printJobs,
  shopDailyCounters,
  walletLedger,
  type createDb,
} from "@printflow/db";
import {
  encryptPickupPin,
  generatePickupPin,
  getIstDateString,
  hashPickupPin,
} from "./orderState.ts";
import { publishNotification, realtimeBus } from "./realtime.ts";

type Db = ReturnType<typeof createDb>["db"];

export async function getWalletBalancePaise(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({
      balance: sql<number>`COALESCE(SUM(${walletLedger.amountPaise}), 0)::int`,
    })
    .from(walletLedger)
    .where(eq(walletLedger.userId, userId));
  return row?.balance ?? 0;
}

export async function getWalletTransactions(db: Db, userId: string, limit = 50) {
  return db
    .select()
    .from(walletLedger)
    .where(eq(walletLedger.userId, userId))
    .orderBy(desc(walletLedger.createdAt))
    .limit(limit);
}

export async function creditWallet(
  db: Db,
  params: {
    userId: string;
    orderId?: string | null;
    type: "REFUND_CREDIT" | "PROMO_CREDIT" | "ADMIN_ADJUSTMENT";
    amountPaise: number;
    idempotencyKey: string;
    note?: string;
  },
): Promise<{ credited: boolean; balancePaise: number }> {
  if (!Number.isInteger(params.amountPaise) || params.amountPaise <= 0) {
    throw new Error("Wallet credit amount must be a positive integer in paise");
  }

  const inserted = await db
    .insert(walletLedger)
    .values({
      userId: params.userId,
      orderId: params.orderId ?? null,
      type: params.type,
      amountPaise: params.amountPaise,
      idempotencyKey: params.idempotencyKey,
      note: params.note ?? null,
    })
    .onConflictDoNothing({
      target: [walletLedger.userId, walletLedger.idempotencyKey],
    })
    .returning({ id: walletLedger.id });

  const balancePaise = await getWalletBalancePaise(db, params.userId);
  const credited = inserted.length > 0;

  if (credited) {
    const rupees = (params.amountPaise / 100).toFixed(2);
    realtimeBus.emitToUser(params.userId, "WALLET_UPDATE", {
      balancePaise,
      deltaPaise: params.amountPaise,
      type: params.type,
    });
    await publishNotification(db, {
      userId: params.userId,
      type: "WALLET_CREDIT",
      title: `Rs. ${rupees} added to PrintFlow Wallet`,
      body: params.note ?? "Credit is ready for instant checkout on your next print.",
      data: { amountPaise: params.amountPaise, balancePaise },
    });
  }

  return { credited, balancePaise };
}

export class WalletCheckoutError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function payOrderWithWallet(
  db: Db,
  params: { orderId: string; userId: string },
) {
  const result = await db.transaction(async (tx) => {
    // 1. Check global wallet toggle
    const [settings] = await tx
      .select({ walletEnabled: platformSettings.walletEnabled })
      .from(platformSettings)
      .where(eq(platformSettings.id, "global"))
      .limit(1);
    if (settings && !settings.walletEnabled) {
      throw new WalletCheckoutError(403, "PrintFlow Wallet payments are currently disabled");
    }

    // 2. Lock user row FIRST so concurrent wallet checkouts cannot double-spend
    await tx.execute(sql`SELECT id FROM users WHERE id = ${params.userId} FOR UPDATE`);

    // 3. Lock order row and verify ownership & payable state
    const lockedOrder = await tx.execute(
      sql`SELECT id, order_code, shop_id, printer_id, customer_id, status, total_paise, price_breakdown_json
          FROM orders WHERE id = ${params.orderId} FOR UPDATE`,
    );
    const ord = lockedOrder.rows[0] as
      | {
          id: string;
          order_code: string;
          shop_id: string;
          printer_id: string;
          customer_id: string;
          status: string;
          total_paise: number;
          price_breakdown_json: Record<string, unknown>;
        }
      | undefined;

    if (!ord) {
      throw new WalletCheckoutError(404, "Order not found");
    }
    if (ord.customer_id !== params.userId) {
      throw new WalletCheckoutError(403, "Forbidden");
    }
    if (ord.status !== "PAYMENT_PENDING") {
      throw new WalletCheckoutError(
        409,
        `Order cannot be paid via wallet in status ${ord.status}`,
      );
    }

    // 3b. Verify shop & printer are still live before debiting customer wallet
    const shopCheck = await tx.execute(
      sql`SELECT is_approved, is_accepting_orders FROM shops WHERE id = ${ord.shop_id}`,
    );
    const sh = shopCheck.rows[0] as
      | { is_approved?: boolean; is_accepting_orders?: boolean }
      | undefined;
    if (!sh || !sh.is_approved || !sh.is_accepting_orders) {
      throw new WalletCheckoutError(409, "Shop is currently not accepting orders");
    }

    const printerCheck = await tx.execute(
      sql`SELECT status FROM printers WHERE id = ${ord.printer_id}`,
    );
    const pr = printerCheck.rows[0] as { status?: string } | undefined;
    if (!pr || pr.status === "DISABLED") {
      throw new WalletCheckoutError(409, "Selected printer is currently disabled");
    }

    // 4. Compute exact balance under user row lock
    const balRes = await tx.execute(
      sql`SELECT COALESCE(SUM(amount_paise), 0)::int AS balance FROM wallet_ledger WHERE user_id = ${params.userId}`,
    );
    const currentBalance = Number((balRes.rows[0] as { balance?: number })?.balance ?? 0);
    if (currentBalance < ord.total_paise) {
      throw new WalletCheckoutError(
        402,
        `Insufficient wallet balance (available: ${currentBalance} paise, required: ${ord.total_paise} paise)`,
      );
    }

    // 5. Debit wallet idempotently
    await tx.insert(walletLedger).values({
      userId: params.userId,
      orderId: ord.id,
      type: "ORDER_DEBIT",
      amountPaise: -ord.total_paise,
      idempotencyKey: `order-debit:${ord.id}`,
      note: `Wallet payment for order ${ord.order_code}`,
    });

    // 6. Atomically mint sequential daily token (Bug 02 defense)
    const istDate = getIstDateString();
    const counterRes = await tx
      .insert(shopDailyCounters)
      .values({ shopId: ord.shop_id, counterDate: istDate, lastTokenNo: 1 })
      .onConflictDoUpdate({
        target: [shopDailyCounters.shopId, shopDailyCounters.counterDate],
        set: { lastTokenNo: sql`${shopDailyCounters.lastTokenNo} + 1` },
      })
      .returning({ lastTokenNo: shopDailyCounters.lastTokenNo });
    const dailyTokenNo = counterRes[0].lastTokenNo;

    // 7. Generate private 4-digit pickup PIN & mark order PAID
    const pickupPin = generatePickupPin();
    const pickupPinHash = hashPickupPin(ord.id, pickupPin);
    const sealedPin = encryptPickupPin(pickupPin);
    const updatedBreakdown = {
      ...(ord.price_breakdown_json ?? {}),
      sealedPickupPin: sealedPin,
      paidVia: "WALLET",
    };

    const now = new Date();
    const [updatedOrder] = await tx
      .update(orders)
      .set({
        status: "PAID",
        dailyTokenNo,
        pickupPinHash,
        priceBreakdownJson: updatedBreakdown,
        paidAt: now,
        updatedAt: now,
      })
      .where(eq(orders.id, ord.id))
      .returning();

    // 8. Record captured wallet payment & append-only shop ledger
    const walletPayId = `wallet_pay_${crypto.randomBytes(8).toString("hex")}`;
    await tx
      .update(payments)
      .set({
        gateway: "WALLET",
        gatewayPaymentId: walletPayId,
        status: "CAPTURED",
        method: "wallet",
        reconciledAt: now,
        updatedAt: now,
      })
      .where(eq(payments.orderId, ord.id));

    const platformFeePaise = Number(
      (ord.price_breakdown_json as { platformFeePaise?: number })?.platformFeePaise ?? 0,
    );

    await tx.insert(ledgerEntries).values({
      shopId: ord.shop_id,
      orderId: ord.id,
      type: "ORDER_CREDIT",
      amountPaise: ord.total_paise,
      note: `Wallet payment captured for ${ord.order_code}`,
    });

    if (platformFeePaise > 0) {
      await tx.insert(ledgerEntries).values({
        shopId: ord.shop_id,
        orderId: ord.id,
        type: "PLATFORM_FEE_DEBIT",
        amountPaise: -platformFeePaise,
        note: `Platform commission for ${ord.order_code}`,
      });
    }

    // 9. Dispatch print job to shop's Windows Print Agent
    await tx
      .insert(printJobs)
      .values({
        orderId: ord.id,
        printerId: ord.printer_id,
        attemptNo: 1,
        status: "DISPATCHED",
      })
      .onConflictDoNothing();

    return {
      order: updatedOrder,
      pickupPin,
      dailyTokenNo,
      remainingBalancePaise: currentBalance - ord.total_paise,
    };
  });

  // 10. Post-commit real-time SSE + persistent notification
  realtimeBus.emitToUser(params.userId, "ORDER_STATUS", {
    orderId: result.order.id,
    orderCode: result.order.orderCode,
    status: "PAID",
    dailyTokenNo: result.dailyTokenNo,
  });
  realtimeBus.emitToShop(result.order.shopId, "QUEUE_UPDATE", {
    orderId: result.order.id,
    orderCode: result.order.orderCode,
    dailyTokenNo: result.dailyTokenNo,
    status: "PAID",
  });
  await publishNotification(db, {
    userId: params.userId,
    type: "ORDER_PAID",
    title: `Order ${result.order.orderCode} Paid (Token #${result.dailyTokenNo})`,
    body: `Sent to printer queue! Keep your private 4-digit PIN ready for pickup.`,
    data: { orderId: result.order.id, dailyTokenNo: result.dailyTokenNo },
  });

  return result;
}
