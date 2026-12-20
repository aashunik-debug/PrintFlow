import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { users } from "@printflow/db";
import { buildApp } from "../src/app.ts";

describe("Step 15 Super Admin Control Center: Settings, Users, Disputes, Broadcast & Analytics Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  let customerToken = "";
  let customerId = "";
  let shopkeeperToken = "";
  let adminToken = "";
  let adminId = "";

  const uid = () => crypto.randomBytes(4).toString("hex");

  async function registerUser(role: "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN") {
    const email = `s15-${role.toLowerCase()}-${uid()}@printflow.test`;
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: `Step15 ${role}`,
        email,
        password: "Password@123",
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

  before(async () => {
    app = await buildApp();
    const c = await registerUser("CUSTOMER");
    customerToken = c.token;
    customerId = c.userId;
    shopkeeperToken = (await registerUser("SHOPKEEPER")).token;
    const ad = await registerUser("SUPER_ADMIN");
    adminToken = ad.token;
    adminId = ad.userId;
  });

  after(async () => {
    await app.close();
  });

  it("blocks non-admins from all /admin control endpoints (403)", async () => {
    const routes = [
      { method: "GET" as const, url: "/admin/settings" },
      { method: "GET" as const, url: "/admin/users" },
      { method: "GET" as const, url: "/admin/orders" },
      { method: "GET" as const, url: "/admin/printers" },
      { method: "GET" as const, url: "/admin/refunds" },
      { method: "GET" as const, url: "/admin/tickets" },
      { method: "GET" as const, url: "/admin/analytics" },
    ];
    for (const r of routes) {
      const cRes = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: `Bearer ${customerToken}` },
      });
      assert.equal(cRes.statusCode, 403);
      const sRes = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: `Bearer ${shopkeeperToken}` },
      });
      assert.equal(sRes.statusCode, 403);
    }
  });

  it("loads and updates dynamic platform settings (commission, subscriptions, wallet)", async () => {
    const getRes = await app.inject({
      method: "GET",
      url: "/admin/settings",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getRes.statusCode, 200);

    const patchRes = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        defaultCommissionBps: 750,
        shopSubscriptionMonthlyPaise: 9900,
        walletEnabled: true,
      },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().settings.defaultCommissionBps, 750);
    assert.equal(patchRes.json().settings.shopSubscriptionMonthlyPaise, 9900);

    // Restore default 5% & Rs. 0 subscription for clean test state
    await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { defaultCommissionBps: 500, shopSubscriptionMonthlyPaise: 0 },
    });
  });

  it("manages user status, blocks self-suspension, and cuts off suspended user immediately", async () => {
    const selfBlock = await app.inject({
      method: "PATCH",
      url: `/admin/users/${adminId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isActive: false },
    });
    assert.equal(selfBlock.statusCode, 400);

    const suspend = await app.inject({
      method: "PATCH",
      url: `/admin/users/${customerId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isActive: false, reason: "Audit test suspension" },
    });
    assert.equal(suspend.statusCode, 200);
    assert.equal(suspend.json().user.isActive, false);

    // Suspended customer's existing JWT is rejected immediately (401)
    const denied = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(denied.statusCode, 401);

    // Restore customer
    const restore = await app.inject({
      method: "PATCH",
      url: `/admin/users/${customerId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isActive: true },
    });
    assert.equal(restore.statusCode, 200);
  });

  it("resolves customer disputes with idempotent instant PrintFlow Wallet credit", async () => {
    const tRes = await app.inject({
      method: "POST",
      url: "/support/tickets",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        category: "PAYMENT_DISPUTE",
        subject: "Double charge check",
        description: "Testing admin dispute resolution with wallet credit",
      },
    });
    assert.equal(tRes.statusCode, 201);
    const ticketId = tRes.json().ticket.id;

    // Resolve with Rs. 15.00 (1500 paise) wallet credit
    const res1 = await app.inject({
      method: "PATCH",
      url: `/admin/tickets/${ticketId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        status: "RESOLVED",
        resolutionNote: "Verified and credited Rs. 15 to PrintFlow Wallet",
        creditWalletPaise: 1500,
      },
    });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.json().ticket.status, "RESOLVED");
    assert.equal(res1.json().walletCredit.credited, true);

    // Re-calling resolution with same ticketId MUST NOT double-credit wallet
    const res2 = await app.inject({
      method: "PATCH",
      url: `/admin/tickets/${ticketId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        status: "CLOSED",
        creditWalletPaise: 1500,
      },
    });
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.json().walletCredit.credited, false);
  });

  it("sends role-targeted broadcast notifications and returns IST-bucketed analytics", async () => {
    const bc = await app.inject({
      method: "POST",
      url: "/admin/notifications/broadcast",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        audience: "CUSTOMERS",
        title: "Exam Week Express Printing",
        body: "Use 2-Up or 4-Up layout to save up to 75% on lecture notes!",
      },
    });
    assert.equal(bc.statusCode, 201, `Broadcast failed: ${bc.payload}`);
    assert.ok(bc.json().sentCount >= 1);

    const an = await app.inject({
      method: "GET",
      url: "/admin/analytics?days=30",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(an.statusCode, 200);
    const { kpis } = an.json();
    assert.ok(kpis.usersTotal >= 3);
    assert.ok(typeof kpis.grossVolumePaise === "number");
    assert.ok(typeof kpis.platformRevenuePaise === "number");
  });

  it("rejects invalid status filters cleanly (400) and escapes SQL LIKE wildcards", async () => {
    const badOrdStatus = await app.inject({
      method: "GET",
      url: "/admin/orders?status=TOTALLY_INVALID",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(badOrdStatus.statusCode, 400);

    const badTktStatus = await app.inject({
      method: "GET",
      url: "/admin/tickets?status=NOPE",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(badTktStatus.statusCode, 400);

    // Wildcard search "%" must be escaped literally and never dump all users
    const wildcard = await app.inject({
      method: "GET",
      url: "/admin/users?q=%25",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(wildcard.statusCode, 200);
    assert.equal(wildcard.json().users.length, 0);
  });

  it("caps dispute wallet credits at the referenced order total (prevents over-credit typos)", async () => {
    const [sampleOrder] = await app.db.query.orders.findMany({ limit: 1 });
    if (!sampleOrder) return;

    const tRes = await app.inject({
      method: "POST",
      url: "/support/tickets",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        orderId: sampleOrder.id,
        category: "PAYMENT_DISPUTE",
        subject: "Over-credit cap test",
        description: "Attempting a credit higher than order total must return 400",
      },
    });
    assert.equal(tRes.statusCode, 201);
    const ticketId = tRes.json().ticket.id;

    const overCredit = await app.inject({
      method: "PATCH",
      url: `/admin/tickets/${ticketId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        status: "RESOLVED",
        creditWalletPaise: sampleOrder.totalPaise + 1000,
      },
    });
    assert.equal(overCredit.statusCode, 400);
  });
});
