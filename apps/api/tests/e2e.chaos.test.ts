import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { ledgerEntries, orders, payments, printJobs, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { reconcileStaleOrders } from "../src/lib/orderState.ts";
import {
  computeCheckoutSignature,
  computeWebhookSignature,
  registerMockGatewayPayment,
} from "../src/lib/razorpay.ts";

async function makePdfBytes(pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([595, 842]);
  return Buffer.from(await pdf.save());
}

describe("Step 9 End-to-End Golden Lifecycle & Payment Chaos Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();

  let customerToken = "";
  let shopkeeperToken = "";
  let adminToken = "";
  let shopId = "";
  let qrSlug = "";
  let printerId = "";
  let agentKey = "";
  let verifiedDocId = "";

  async function reg(email: string, name: string, role?: "SHOPKEEPER" | "SUPER_ADMIN") {
    const r = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name, email, password: "StrongPassword123!" },
    });
    assert.equal(r.statusCode, 201);
    const body = r.json() as { user: { id: string }; accessToken: string };
    if (role) {
      await app.db.update(users).set({ role }).where(eq(users.id, body.user.id));
      const l = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email, password: "StrongPassword123!" },
      });
      return (l.json() as { accessToken: string }).accessToken;
    }
    return body.accessToken;
  }

  before(async () => {
    app = await buildApp();
    customerToken = await reg(`e2e_cust_${suffix}@printflow.test`, "E2E Student");
    shopkeeperToken = await reg(`e2e_shop_${suffix}@printflow.test`, "E2E Shopkeeper", "SHOPKEEPER");
    adminToken = await reg(`e2e_admin_${suffix}@printflow.test`, "E2E SuperAdmin", "SUPER_ADMIN");
  });

  after(async () => {
    await app.close();
  });

  it("executes the complete 10-stage PrintFlow golden lifecycle from shop onboarding to PIN pickup & ledger", async () => {
    // 1. Shopkeeper onboards shop
    const sRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        name: "Shivajinagar Campus Print",
        address: "Shivajinagar, Pune",
        city: "Pune",
        latitude: 18.5308,
        longitude: 73.8475,
      },
    });
    assert.equal(sRes.statusCode, 201);
    shopId = sRes.json().shop.id;
    qrSlug = sRes.json().shop.qrSlug;

    // 2. Super Admin approves shop (5% commission) & Shopkeeper opens it
    const appRes = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true, commissionBps: 500 },
    });
    assert.equal(appRes.statusCode, 200);

    await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/status`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { isAcceptingOrders: true },
    });

    // 3. Shopkeeper adds printer
    const pRes = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/printers`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        osPrinterName: "HP LaserJet E2E",
        displayName: "Main A4 Duplex",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: true, supportsDuplex: true, ppm: 30 },
        pricingJson: { bwSinglePaise: 200, bwDuplexPaise: 150, colorSinglePaise: 1000, colorDuplexPaise: 800 },
      },
    });
    assert.equal(pRes.statusCode, 201);
    printerId = pRes.json().printer.id;

    // 4. Shopkeeper pairs Windows Print Agent & agent heartbeat promotes printer ONLINE
    const mint = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/agent-pairings`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { machineName: "COUNTER-WIN11" },
    });
    const pair = await app.inject({
      method: "POST",
      url: "/agent/pair",
      payload: { pairingCode: mint.json().pairingCode, machineName: "COUNTER-WIN11" },
    });
    agentKey = pair.json().apiKey;

    const hb = await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentKey },
      payload: { printers: [{ osPrinterName: "HP LaserJet E2E", status: "ONLINE", paperStockRemaining: 500 }] },
    });
    assert.equal(hb.json().updatedPrinters, 1);

    // 5. Customer resolves QR & sees ONLINE printer
    const qrRes = await app.inject({ method: "GET", url: `/s/${qrSlug}` });
    assert.equal(qrRes.statusCode, 200);
    assert.equal(qrRes.json().printers[0].status, "ONLINE");

    // 6. Customer uploads verified 4-page PDF
    const pdfBytes = await makePdfBytes(4);
    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { filename: "thesis_ch1.pdf", mimeType: "application/pdf", fileSizeBytes: pdfBytes.length },
    });
    verifiedDocId = pre.json().documentId;
    const putPath = new URL(pre.json().uploadUrl).pathname + new URL(pre.json().uploadUrl).search;
    await app.inject({ method: "PUT", url: putPath, headers: { "content-type": "application/pdf" }, payload: pdfBytes });
    const comp = await app.inject({
      method: "POST",
      url: `/documents/${verifiedDocId}/complete`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(comp.json().document.pageCount, 4);

    // 7. Customer places idempotent order (4 pages * 150 paise B&W duplex * 2 copies = 1200 paise)
    const oRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `e2e-gold-${suffix}` },
      payload: {
        shopId,
        printerId,
        documentId: verifiedDocId,
        printConfig: { colorMode: "BW", duplex: true, copies: 2, paperSize: "A4", pageRange: "ALL" },
      },
    });
    assert.equal(oRes.statusCode, 201);
    const { order, checkout } = oRes.json();
    assert.equal(order.totalPaise, 1200);

    // 8. Razorpay webhook settles order
    const whBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: { id: `pay_gold_${suffix}`, order_id: checkout.gatewayOrderId, amount: 1200, method: "upi" },
        },
      },
    });
    const whRes = await app.inject({
      method: "POST",
      url: "/webhooks/razorpay",
      headers: { "content-type": "application/json", "x-razorpay-signature": computeWebhookSignature(whBody) },
      payload: whBody,
    });
    assert.equal(whRes.json().result, "SETTLED");

    // 9. Windows Agent claims job, downloads %PDF-, reports SPOOLING -> PRINTED (order -> READY)
    const claim = await app.inject({ method: "GET", url: "/agent/jobs/next", headers: { "x-agent-key": agentKey } });
    const job = claim.json().job;
    assert.ok(job && job.orderId === order.id);

    const dlPath = new URL(job.downloadUrl).pathname + new URL(job.downloadUrl).search;
    const dl = await app.inject({ method: "GET", url: dlPath });
    assert.equal(dl.rawPayload.subarray(0, 5).toString("ascii"), "%PDF-");

    await app.inject({
      method: "POST",
      url: `/agent/jobs/${job.jobId}/status`,
      headers: { "x-agent-key": agentKey },
      payload: { status: "SPOOLING" },
    });
    const printed = await app.inject({
      method: "POST",
      url: `/agent/jobs/${job.jobId}/status`,
      headers: { "x-agent-key": agentKey },
      payload: { status: "PRINTED" },
    });
    assert.equal(printed.json().orderStatus, "READY");

    // 10. Customer reads private PIN from /dashboard/customer; Shopkeeper verifies PIN & collects; Ledger = 1140 paise
    const custDash = await app.inject({
      method: "GET",
      url: "/dashboard/customer",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    const myOrder = (custDash.json().orders as Array<{ id: string; pickupPin: string }>).find((o) => o.id === order.id);
    assert.ok(myOrder && /^\d{4}$/.test(myOrder.pickupPin));

    const collect = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/collect`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { pickupPin: myOrder.pickupPin },
    });
    assert.equal(collect.statusCode, 200);
    assert.equal(collect.json().order.status, "COLLECTED");

    const ledger = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/ledger`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    // 1200 paise gross - 5% platform fee (60 paise) = 1140 paise net
    assert.equal(ledger.json().netBalancePaise, 1140);
  });

  it("survives simultaneous 3-layer payment race (client verify + webhook + reconciliation) with zero duplicate tokens or ledger entries", async () => {
    const oRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `e2e-3way-${suffix}` },
      payload: {
        shopId,
        printerId,
        documentId: verifiedDocId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    const { order, checkout } = oRes.json();
    const payId = `pay_3way_${suffix}`;

    // Backdate order by 2 min & register gateway capture so Layer 3 also races Layer 1 & Layer 2
    await app.db.update(orders).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(orders.id, order.id));
    registerMockGatewayPayment({
      id: payId,
      order_id: checkout.gatewayOrderId,
      amount: order.totalPaise,
      status: "captured",
      method: "upi",
    });

    const whBody = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: payId, order_id: checkout.gatewayOrderId, amount: order.totalPaise, method: "upi" } } },
    });

    const [l1, l2, l3] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/orders/${order.id}/verify-payment`,
        headers: { authorization: `Bearer ${customerToken}` },
        payload: {
          razorpayOrderId: checkout.gatewayOrderId,
          razorpayPaymentId: payId,
          razorpaySignature: computeCheckoutSignature(checkout.gatewayOrderId, payId),
        },
      }),
      app.inject({
        method: "POST",
        url: "/webhooks/razorpay",
        headers: { "content-type": "application/json", "x-razorpay-signature": computeWebhookSignature(whBody) },
        payload: whBody,
      }),
      reconcileStaleOrders(app.db, { minAgeSeconds: 60 }),
    ]);

    assert.equal(l1.statusCode, 200);
    assert.equal(l2.statusCode, 200);
    assert.ok(l3.checked >= 0);

    // Strictly 1 print job & strictly 2 ledger rows (ORDER_CREDIT + PLATFORM_FEE_DEBIT)
    const jobs = await app.db.select().from(printJobs).where(eq(printJobs.orderId, order.id));
    const entries = await app.db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, order.id));
    assert.equal(jobs.length, 1);
    assert.equal(entries.length, 2);
  });

  it("cleanly expires abandoned PAYMENT_PENDING orders after 30 minutes via reconciliation", async () => {
    const oRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `e2e-exp-${suffix}` },
      payload: {
        shopId,
        printerId,
        documentId: verifiedDocId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    const { order } = oRes.json();

    // Backdate 35 minutes with zero payment at gateway
    await app.db.update(orders).set({ createdAt: new Date(Date.now() - 35 * 60 * 1000) }).where(eq(orders.id, order.id));

    const summary = await reconcileStaleOrders(app.db, { minAgeSeconds: 60, expireAfterMinutes: 30 });
    assert.ok(summary.expired >= 1);

    const [updatedOrder] = await app.db.select().from(orders).where(eq(orders.id, order.id));
    const [updatedPayment] = await app.db.select().from(payments).where(eq(payments.orderId, order.id));
    assert.equal(updatedOrder.status, "CANCELLED");
    assert.equal(updatedPayment.status, "FAILED");
  });

  it("enforces strict guest & unauthenticated boundaries across shop, admin, and agent routes", async () => {
    const g = await app.inject({ method: "POST", url: "/auth/guest", payload: {} });
    const c=g.cookies[0];const guestCookie=c.name+"="+c.value;

    const r1 = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { cookie: guestCookie },
      payload: { name: "Fake", address: "Fake Street", city: "Pune", latitude: 18.5, longitude: 73.8 },
    });
    assert.equal(r1.statusCode, 403);

    const r2 = await app.inject({
      method: "GET",
      url: "/dashboard/admin",
      headers: { cookie: guestCookie },
    });
    assert.equal(r2.statusCode, 403);

    const r3 = await app.inject({ method: "GET", url: "/agent/jobs/next" });
    assert.equal(r3.statusCode, 401);
  });
});
