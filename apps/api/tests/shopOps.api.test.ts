import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { orders, printers, printJobs, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { creditWallet } from "../src/lib/wallet.ts";

describe("Step 14 Shopkeeper Ops: Timings, QR Pickup, Retry Print, WMI Alerts & Payout Reports Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  let customerToken = "";
  let customerId = "";
  let shopkeeperToken = "";
  let otherShopkeeperToken = "";
  let adminToken = "";
  let shopId = "";
  let otherShopId = "";
  let printerId = "";
  let agentApiKey = "";

  const uid = () => crypto.randomBytes(4).toString("hex");

  async function makePdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
    return Buffer.from(await doc.save());
  }

  async function registerUser(role: "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN") {
    const email = `s14-${role.toLowerCase()}-${uid()}@printflow.test`;
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: `Step14 ${role}`,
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

  async function createPaidWalletOrder(pages: number) {
    const bytes = await makePdf(pages);
    const presign = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { filename: `doc-${uid()}.pdf`, mimeType: "application/pdf", fileSizeBytes: bytes.length },
    });
    const { documentId, uploadUrl } = presign.json();
    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: bytes,
    });
    await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${customerToken}` },
    });

    const ordRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerToken}`,
        "idempotency-key": `s14-${uid()}`,
      },
      payload: {
        shopId,
        printerId,
        documentId,
        printConfig: {
          colorMode: "BW",
          duplex: false,
          copies: 1,
          paperSize: "A4",
          orientation: "PORTRAIT",
          pagesPerSheet: 1,
          pageRange: "ALL",
        },
      },
    });
    assert.equal(ordRes.statusCode, 201);
    const ord = ordRes.json().order;

    const payRes = await app.inject({
      method: "POST",
      url: `/orders/${ord.id}/pay-wallet`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(payRes.statusCode, 200);
    return { orderId: ord.id as string, pickupPin: payRes.json().pickupPin as string };
  }

  before(async () => {
    app = await buildApp();
    const c = await registerUser("CUSTOMER");
    customerToken = c.token;
    customerId = c.userId;
    shopkeeperToken = (await registerUser("SHOPKEEPER")).token;
    otherShopkeeperToken = (await registerUser("SHOPKEEPER")).token;
    adminToken = (await registerUser("SUPER_ADMIN")).token;

    await creditWallet(app.db, {
      userId: customerId,
      type: "PROMO_CREDIT",
      amountPaise: 5000,
      idempotencyKey: `s14-seed-${uid()}`,
    });

    const s1 = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        name: `Step14 Main Shop ${uid()}`,
        address: "Shivajinagar, Pune",
        city: "Pune",
        latitude: 18.5308,
        longitude: 73.8475,
      },
    });
    shopId = s1.json().shop.id;

    const s2 = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
      payload: {
        name: `Step14 Other Shop ${uid()}`,
        address: "Baner, Pune",
        city: "Pune",
        latitude: 18.559,
        longitude: 73.7868,
      },
    });
    otherShopId = s2.json().shop.id;

    await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true },
    });
    await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/status`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { isAcceptingOrders: true },
    });

    const pRes = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/printers`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        osPrinterName: "Epson_Counter_01",
        displayName: "Epson EcoTank Counter 1",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: true, supportsDuplex: true, ppm: 20 },
        pricingJson: { bwSinglePaise: 200, bwDuplexPaise: 150, colorSinglePaise: 1000, colorDuplexPaise: 800 },
      },
    });
    printerId = pRes.json().printer.id;

    // Pair Windows agent for heartbeat/alert tests
    const codeRes = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/agent-pairings`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { machineName: "SHOP-PC-01" },
    });
    const pairRes = await app.inject({
      method: "POST",
      url: "/agent/pair",
      payload: { pairingCode: codeRes.json().pairingCode, machineName: "SHOP-PC-01" },
    });
    assert.equal(pairRes.statusCode, 200);
    agentApiKey = pairRes.json().apiKey;
  });

  after(async () => {
    await app.close();
  });

  it("updates weekly shop operating hours and blocks cross-shopkeeper IDOR", async () => {
    const timings = {
      timezone: "Asia/Kolkata",
      days: {
        mon: { open: "08:30", close: "21:00", closed: false },
        tue: { open: "08:30", close: "21:00", closed: false },
        wed: { open: "08:30", close: "21:00", closed: false },
        thu: { open: "08:30", close: "21:00", closed: false },
        fri: { open: "08:30", close: "21:00", closed: false },
        sat: { open: "09:00", close: "20:00", closed: false },
        sun: { open: "10:00", close: "14:00", closed: true },
      },
    };

    const idor = await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/timings`,
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
      payload: timings,
    });
    assert.equal(idor.statusCode, 403);

    const ok = await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/timings`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: timings,
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().shop.timingsJson.days.sun.closed, true);
  });

  it("verifies customer pickup via QR scan, blocks wrong PIN & cross-shop QR, and retries failed jobs", async () => {
    const { orderId, pickupPin } = await createPaidWalletOrder(2);

    // Simulate job failure -> shopkeeper retries -> attemptNo = 2
    await app.db.update(orders).set({ status: "FAILED" }).where(eq(orders.id, orderId));
    await app.db.update(printJobs).set({ status: "ERROR" }).where(eq(printJobs.orderId, orderId));

    const idorRetry = await app.inject({
      method: "POST",
      url: `/orders/${orderId}/retry-print`,
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
    });
    assert.equal(idorRetry.statusCode, 403);

    const retryOk = await app.inject({
      method: "POST",
      url: `/orders/${orderId}/retry-print`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(retryOk.statusCode, 201);
    assert.equal(retryOk.json().printJob.attemptNo, 2);
    assert.equal(retryOk.json().order.status, "PAID");

    // Mark order READY and test QR pickup verification
    await app.db.update(orders).set({ status: "READY" }).where(eq(orders.id, orderId));

    // Wrong PIN -> 403
    const badPin = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/collect-qr`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { qrPayload: `PF-PICKUP:${orderId}:${pickupPin === "0000" ? "9999" : "0000"}` },
    });
    assert.equal(badPin.statusCode, 403);

    // Cross-shop scan -> 403
    const wrongShop = await app.inject({
      method: "POST",
      url: `/shops/${otherShopId}/collect-qr`,
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
      payload: { qrPayload: `PF-PICKUP:${orderId}:${pickupPin}` },
    });
    assert.equal(wrongShop.statusCode, 403);

    // Valid QR scan -> COLLECTED
    const collectOk = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/collect-qr`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { qrPayload: `PF-PICKUP:${orderId}:${pickupPin}` },
    });
    assert.equal(collectOk.statusCode, 200);
    assert.equal(collectOk.json().order.status, "COLLECTED");

    // Retrying a COLLECTED order must fail with 409
    const retryCollected = await app.inject({
      method: "POST",
      url: `/orders/${orderId}/retry-print`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(retryCollected.statusCode, 409);
  });

  it("ingests WMI paper/toner alerts via agent heartbeat, deduplicates, and auto-resolves on ONLINE", async () => {
    const hbPayload = {
      printers: [
        {
          osPrinterName: "Epson_Counter_01",
          status: "PAPER_OUT",
          alerts: [
            { code: "LOW_TONER", severity: "WARNING", message: "Black ink below 10%" },
          ],
        },
      ],
    };

    // Send twice -> should deduplicate alerts (2 total: LOW_TONER + PAPER_OUT)
    await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentApiKey },
      payload: hbPayload,
    });
    await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentApiKey },
      payload: hbPayload,
    });

    const list1 = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/alerts`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(list1.statusCode, 200);
    assert.equal(list1.json().alerts.length, 2);

    // Healthy ONLINE heartbeat auto-resolves all open alerts
    await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentApiKey },
      payload: { printers: [{ osPrinterName: "Epson_Counter_01", status: "ONLINE", alerts: [] }] },
    });

    const list2 = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/alerts`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(list2.json().alerts.length, 0);
  });

  it("computes daily sales & payout settlement summary and exports safe CSV", async () => {
    const idor = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/reports/summary`,
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
    });
    assert.equal(idor.statusCode, 403);

    const jsonRep = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/reports/summary?days=7`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(jsonRep.statusCode, 200);
    const { totals, daily } = jsonRep.json();
    assert.ok(totals.grossSalesPaise >= 400);
    assert.equal(
      totals.netPayoutPaise,
      totals.grossSalesPaise - totals.platformCommissionPaise - totals.refundsPaise - totals.payoutsPaise,
    );
    assert.ok(daily.length >= 1);

    const csvRep = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/reports/summary?days=7&format=csv`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(csvRep.statusCode, 200);
    assert.ok(csvRep.headers["content-type"]?.includes("text/csv"));
    assert.ok(csvRep.payload.startsWith("Date,Paid Orders,Pages Printed,Gross Sales (INR)"));
  });

  it("blocks retrying a failed print job when the printer is DISABLED (409 Conflict)", async () => {
    const { orderId } = await createPaidWalletOrder(1);
    await app.db.update(orders).set({ status: "FAILED" }).where(eq(orders.id, orderId));
    await app.db.update(printJobs).set({ status: "ERROR" }).where(eq(printJobs.orderId, orderId));
    await app.db.update(printers).set({ status: "DISABLED" }).where(eq(printers.id, printerId));

    const blocked = await app.inject({
      method: "POST",
      url: `/orders/${orderId}/retry-print`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(blocked.statusCode, 409);

    // Restore printer to OFFLINE so retry succeeds cleanly
    await app.db.update(printers).set({ status: "OFFLINE" }).where(eq(printers.id, printerId));
    const ok = await app.inject({
      method: "POST",
      url: `/orders/${orderId}/retry-print`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(ok.statusCode, 201);
  });

  it("buckets daily payout report strictly by IST date (Asia/Kolkata)", async () => {
    const rep = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/reports/summary?days=7`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(rep.statusCode, 200);
    const { daily } = rep.json();
    const istToday = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    assert.ok(daily.some((d: { date: string }) => d.date === istToday));
  });
});
