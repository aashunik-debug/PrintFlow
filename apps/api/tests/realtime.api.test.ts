import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  platformSettings,
  printerAlerts,
  supportTickets,
  users,
  walletLedger,
} from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { publishNotification, realtimeBus } from "../src/lib/realtime.ts";

describe("Step 11 Schema v2 & Real-Time SSE Engine Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl = "";

  let customerToken = "";
  let customerId = "";
  let otherCustomerToken = "";
  let otherCustomerId = "";
  let shopkeeperToken = "";
  let shopkeeperId = "";
  let adminToken = "";
  let shopId = "";

  const uid = () => crypto.randomBytes(4).toString("hex");

  async function registerUser(role: "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN") {
    const email = `s11-${role.toLowerCase()}-${uid()}@printflow.test`;
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        email,
        password: "Password@123",
        name: `Step11 ${role}`,
        role: role === "SUPER_ADMIN" ? "CUSTOMER" : role,
      },
    });
    assert.equal(reg.statusCode, 201);
    const body = reg.json();
    if (role === "SUPER_ADMIN") {
      await app.db
        .update(users)
        .set({ role: "SUPER_ADMIN" })
        .where(eq(users.id, body.user.id));
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email, password: "Password@123" },
      });
      assert.equal(login.statusCode, 200);
      return { token: login.json().accessToken as string, userId: body.user.id as string };
    }
    return { token: body.accessToken as string, userId: body.user.id as string };
  }

  async function readSseUntil(
    url: string,
    expectedSubstring: string,
    onConnected?: () => void,
    headers?: Record<string, string>,
  ): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    let buffer = "";
    let triggered = false;
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")?.includes("text/event-stream"));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (!triggered && buffer.includes("event: connected")) {
          triggered = true;
          onConnected?.();
        }
        if (buffer.includes(expectedSubstring)) {
          controller.abort();
          break;
        }
      }
    } catch (err: any) {
      if (err?.name !== "AbortError") throw err;
    } finally {
      clearTimeout(timeout);
    }
    return buffer;
  }

  before(async () => {
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const c1 = await registerUser("CUSTOMER");
    customerToken = c1.token;
    customerId = c1.userId;

    const c2 = await registerUser("CUSTOMER");
    otherCustomerToken = c2.token;
    otherCustomerId = c2.userId;

    const sk = await registerUser("SHOPKEEPER");
    shopkeeperToken = sk.token;
    shopkeeperId = sk.userId;

    const ad = await registerUser("SUPER_ADMIN");
    adminToken = ad.token;

    // Create an approved shop for shopkeeper channel tests
    const shopRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        name: `SSE Print Shop ${uid()}`,
        address: "FC Road, Pune",
        city: "Pune",
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });
    assert.equal(shopRes.statusCode, 201);
    shopId = shopRes.json().shop.id;
  });

  after(async () => {
    await app.close();
  });

  it("enforces Schema v2 tables, wallet non-zero check, and idempotent wallet credits", async () => {
    // Upsert global platform settings singleton
    await app.db
      .insert(platformSettings)
      .values({ id: "global", defaultCommissionBps: 500 })
      .onConflictDoNothing();

    const [settings] = await app.db
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.id, "global"));
    assert.ok(settings);
    assert.equal(settings.walletEnabled, true);

    // Wallet credit works once; duplicate idempotencyKey fails uniquely
    const idemKey = `promo-${uid()}`;
    await app.db.insert(walletLedger).values({
      userId: customerId,
      type: "PROMO_CREDIT",
      amountPaise: 2500,
      idempotencyKey: idemKey,
      note: "Welcome credit",
    });

    await assert.rejects(
      app.db.insert(walletLedger).values({
        userId: customerId,
        type: "PROMO_CREDIT",
        amountPaise: 2500,
        idempotencyKey: idemKey,
      }),
    );

    // Zero-paise entry must fail DB CHECK constraint
    await assert.rejects(
      app.db.insert(walletLedger).values({
        userId: customerId,
        type: "ADMIN_ADJUSTMENT",
        amountPaise: 0,
        idempotencyKey: `zero-${uid()}`,
      }),
    );

    // Support ticket table writable
    const [ticket] = await app.db
      .insert(supportTickets)
      .values({
        ticketCode: `TKT-${uid().toUpperCase()}`,
        userId: customerId,
        shopId,
        category: "PRINT_QUALITY",
        subject: "Faded print test",
        description: "Test ticket for schema v2 verification",
      })
      .returning();
    assert.equal(ticket.status, "OPEN");

    // Verify printer_alerts table is queryable
    const alerts = await app.db
      .select()
      .from(printerAlerts)
      .where(eq(printerAlerts.shopId, shopId));
    assert.ok(Array.isArray(alerts));
  });

  it("blocks unauthenticated SSE stream connections with 401", async () => {
    const res = await fetch(`${baseUrl}/events/stream`);
    assert.equal(res.status, 401);
  });

  it("mints a strictly single-use SSE ticket and blocks replay", async () => {
    const ticketRes = await app.inject({
      method: "POST",
      url: "/events/ticket",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(ticketRes.statusCode, 201);
    const { ticket, expiresInSeconds } = ticketRes.json();
    assert.ok(ticket && ticket.length >= 20);
    assert.equal(expiresInSeconds, 60);

    // First use succeeds
    const streamOutput = await readSseUntil(
      `${baseUrl}/events/stream?ticket=${encodeURIComponent(ticket)}`,
      "event: connected",
    );
    assert.ok(streamOutput.includes(customerId));

    // Replay of the exact same ticket must fail with 401
    const replay = await fetch(
      `${baseUrl}/events/stream?ticket=${encodeURIComponent(ticket)}`,
    );
    assert.equal(replay.status, 401);
  });

  it("delivers user-scoped SSE events live and isolates other users & admin events", async () => {
    const ticketRes = await app.inject({
      method: "POST",
      url: "/events/ticket",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    const { ticket } = ticketRes.json();

    const output = await readSseUntil(
      `${baseUrl}/events/stream?ticket=${encodeURIComponent(ticket)}`,
      "MY_ORDER_READY_MARKER",
      () => {
        // Emit events that MUST NOT leak to this customer
        realtimeBus.emitToUser(otherCustomerId, "ORDER_STATUS", {
          secret: "OTHER_USER_LEAK",
        });
        realtimeBus.emitToAdmin("ADMIN_ALERT", { secret: "ADMIN_LEAK" });
        realtimeBus.emitToShop(shopId, "SHOP_QUEUE", { secret: "SHOP_LEAK" });

        // Emit event targeted to this customer
        realtimeBus.emitToUser(customerId, "ORDER_STATUS", {
          status: "READY",
          marker: "MY_ORDER_READY_MARKER",
        });
      },
    );

    assert.ok(output.includes("MY_ORDER_READY_MARKER"));
    assert.ok(!output.includes("OTHER_USER_LEAK"));
    assert.ok(!output.includes("ADMIN_LEAK"));
    assert.ok(!output.includes("SHOP_LEAK"));
  });

  it("routes shop events to shop owner and admin events to SUPER_ADMIN", async () => {
    const skOut = await readSseUntil(
      `${baseUrl}/events/stream`,
      "SHOP_NEW_PAID_ORDER",
      () => {
        realtimeBus.emitToShop(shopId, "QUEUE_UPDATE", {
          marker: "SHOP_NEW_PAID_ORDER",
        });
      },
      { authorization: `Bearer ${shopkeeperToken}` },
    );
    assert.ok(skOut.includes("SHOP_NEW_PAID_ORDER"));
    assert.ok(skOut.includes(`shop:${shopId}`));

    const adOut = await readSseUntil(
      `${baseUrl}/events/stream`,
      "ADMIN_DISPUTE_ALERT",
      () => {
        realtimeBus.emitToAdmin("DISPUTE_OPENED", {
          marker: "ADMIN_DISPUTE_ALERT",
        });
      },
      { authorization: `Bearer ${adminToken}` },
    );
    assert.ok(adOut.includes("ADMIN_DISPUTE_ALERT"));
    assert.ok(adOut.includes("admin:global"));
  });

  it("persists notifications, pushes them over SSE, blocks cross-user IDOR, and marks read", async () => {
    const created = await publishNotification(app.db, {
      userId: customerId,
      type: "ORDER_READY",
      title: "Token #4 Ready",
      body: "Collect your printout at Counter 1",
      data: { tokenNo: 4 },
    });

    const listRes = await app.inject({
      method: "GET",
      url: "/notifications",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(listRes.statusCode, 200);
    assert.ok(listRes.json().unreadCount >= 1);
    assert.ok(
      listRes.json().notifications.some((n: { id: string }) => n.id === created.id),
    );

    // Malformed UUID -> 400
    const badId = await app.inject({
      method: "PATCH",
      url: "/notifications/not-a-uuid/read",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(badId.statusCode, 400);

    // Cross-user IDOR -> 404
    const idor = await app.inject({
      method: "PATCH",
      url: `/notifications/${created.id}/read`,
      headers: { authorization: `Bearer ${otherCustomerToken}` },
    });
    assert.equal(idor.statusCode, 404);

    // Owner marks single read
    const readOne = await app.inject({
      method: "PATCH",
      url: `/notifications/${created.id}/read`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(readOne.statusCode, 200);
    assert.equal(readOne.json().notification.isRead, true);

    // Publish another and test read-all
    await publishNotification(app.db, {
      userId: customerId,
      type: "WALLET_CREDIT",
      title: "₹25 Credited",
      body: "Instant refund added to your PrintFlow Wallet",
    });

    const readAll = await app.inject({
      method: "POST",
      url: "/notifications/read-all",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(readAll.statusCode, 200);
    assert.ok(readAll.json().updatedCount >= 1);

    const afterList = await app.inject({
      method: "GET",
      url: "/notifications",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(afterList.json().unreadCount, 0);
  });

  it("immediately terminates live SSE streams on disconnectUser (logout/suspension)", async () => {
    const out = await readSseUntil(
      `${baseUrl}/events/stream`,
      "event: session_revoked",
      () => {
        const closed = realtimeBus.disconnectUser(customerId, "Account suspended");
        assert.equal(closed, 1);
      },
      { authorization: `Bearer ${customerToken}` },
    );
    assert.ok(out.includes("event: session_revoked"));
    assert.ok(out.includes("Account suspended"));
    assert.equal(realtimeBus.getUserStreamCount(customerId), 0);
  });

  it("caps concurrent SSE streams per user at 5 (429 on 6th) and frees slots on close", async () => {
    const controllers: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

    try {
      for (let i = 0; i < 5; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        const res = await fetch(`${baseUrl}/events/stream`, {
          headers: { authorization: `Bearer ${otherCustomerToken}` },
          signal: ac.signal,
        });
        assert.equal(res.status, 200);
        const reader = res.body!.getReader();
        readers.push(reader);
        // Wait for initial connected frame so server has registered stream
        await reader.read();
      }

      // 6th simultaneous stream must be rejected with 429
      const sixth = await fetch(`${baseUrl}/events/stream`, {
        headers: { authorization: `Bearer ${otherCustomerToken}` },
      });
      assert.equal(sixth.status, 429);
    } finally {
      for (const ac of controllers) ac.abort();
      realtimeBus.disconnectUser(otherCustomerId, "Test cleanup");
    }

    assert.equal(realtimeBus.getUserStreamCount(otherCustomerId), 0);
  });
});
