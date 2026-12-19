import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { auditLogs, ledgerEntries, orders, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { reconcileStaleOrders } from "../src/lib/orderState.ts";
import {
  computeCheckoutSignature,
  computeWebhookSignature,
  registerMockGatewayPayment,
} from "../src/lib/razorpay.ts";

async function makePdfBytes(pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    pdf.addPage([595, 842]);
  }
  return Buffer.from(await pdf.save());
}

describe("Step 6 Server-Side Pricing, Idempotent Checkout, Row-Locked Tokens & 3-Layer Payments Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();

  let customerAToken = "";
  let customerBToken = "";
  let shopkeeperAToken = "";
  let shopkeeperBToken = "";
  let adminToken = "";

  let shopAId = "";
  let printerAId = "";
  let docAId = "";

  async function registerAndPromote(email: string, name: string, role?: "SHOPKEEPER" | "SUPER_ADMIN") {
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name, email, password: "StrongPassword123!" },
    });
    assert.equal(reg.statusCode, 201);
    const body = reg.json() as { user: { id: string }; accessToken: string };
    if (role) {
      await app.db.update(users).set({ role }).where(eq(users.id, body.user.id));
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email, password: "StrongPassword123!" },
      });
      return (login.json() as { accessToken: string }).accessToken;
    }
    return body.accessToken;
  }

  async function uploadReadyPdf(token: string, pages: number): Promise<string> {
    const pdfBytes = await makePdfBytes(pages);
    const presign = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        filename: `doc_${pages}p.pdf`,
        mimeType: "application/pdf",
        fileSizeBytes: pdfBytes.length,
      },
    });
    assert.equal(presign.statusCode, 201);
    const { documentId, uploadUrl } = presign.json() as {
      documentId: string;
      uploadUrl: string;
    };
    const localPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    const put = await app.inject({
      method: "PUT",
      url: localPath,
      headers: { "content-type": "application/pdf" },
      payload: pdfBytes,
    });
    assert.equal(put.statusCode, 200);

    const complete = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(complete.statusCode, 200);
    return documentId;
  }

  before(async () => {
    app = await buildApp();
    customerAToken = await registerAndPromote(`cust_a_${suffix}@printflow.test`, "Customer A");
    customerBToken = await registerAndPromote(`cust_b_${suffix}@printflow.test`, "Customer B");
    shopkeeperAToken = await registerAndPromote(`shop_a_${suffix}@printflow.test`, "Shop A Owner", "SHOPKEEPER");
    shopkeeperBToken = await registerAndPromote(`shop_b_${suffix}@printflow.test`, "Shop B Owner", "SHOPKEEPER");
    adminToken = await registerAndPromote(`admin6_${suffix}@printflow.test`, "Super Admin", "SUPER_ADMIN");

    // Create & approve Shop A
    const createShop = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
      payload: {
        name: "FC Road Express Print",
        address: "FC Road, Pune",
        city: "Pune",
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });
    assert.equal(createShop.statusCode, 201);
    shopAId = createShop.json().shop.id;

    const approve = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopAId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true, commissionBps: 500 },
    });
    assert.equal(approve.statusCode, 200);

    const openShopA = await app.inject({
      method: "PATCH",
      url: `/shops/${shopAId}/status`,
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
      payload: { isAcceptingOrders: true },
    });
    assert.equal(openShopA.statusCode, 200);

    const addPrinter = await app.inject({
      method: "POST",
      url: `/shops/${shopAId}/printers`,
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
      payload: {
        osPrinterName: "HP LaserJet Pro M404dn",
        displayName: "Fast B&W + Color Duplex",
        capabilitiesJson: {
          paperSizes: ["A4"],
          supportsColor: true,
          supportsDuplex: true,
          ppm: 38,
        },
        pricingJson: {
          bwSinglePaise: 200,
          bwDuplexPaise: 150,
          colorSinglePaise: 1000,
          colorDuplexPaise: 800,
        },
      },
    });
    assert.equal(addPrinter.statusCode, 201);
    printerAId = addPrinter.json().printer.id;

    // Upload a verified 5-page PDF for Customer A
    docAId = await uploadReadyPdf(customerAToken, 5);
  });

  after(async () => {
    await app.close();
  });

  it("computes exact server-side integer paise price (custom pageRange, copies, duplex) and ignores client tampering", async () => {
    // 5-page PDF, pageRange "1-2,5" = 3 selected pages, COLOR + duplex = 800 paise/page, 2 copies = 4800 paise
    const res = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-price-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        totalPaise: 1, // tampered client field must be ignored
        printConfig: {
          colorMode: "COLOR",
          duplex: true,
          copies: 2,
          paperSize: "A4",
          pageRange: "1-2,5",
        },
      },
    });

    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.order.totalPaise, 4800);
    assert.equal(body.order.priceBreakdown.selectedPages, 3);
    assert.equal(body.order.priceBreakdown.platformFeePaise, 240); // 5% of 4800
    assert.equal(body.order.priceBreakdown.shopNetPaise, 4560);

    // Reject out-of-bounds page range (page 9 on 5-page PDF)
    const badRange = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-badrange-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1-9" },
      },
    });
    assert.equal(badRange.statusCode, 400);
  });

  it("Bug 03 defense: 5 concurrent POST /orders with same Idempotency-Key create strictly 1 order", async () => {
    const sharedKey = `idem-race-${suffix}`;
    const calls = Array.from({ length: 5 }, () =>
      app.inject({
        method: "POST",
        url: "/orders",
        headers: {
          authorization: `Bearer ${customerAToken}`,
          "idempotency-key": sharedKey,
        },
        payload: {
          shopId: shopAId,
          printerId: printerAId,
          documentId: docAId,
          printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "ALL" },
        },
      }),
    );

    const responses = await Promise.all(calls);
    const ids = new Set<string>();
    for (const r of responses) {
      assert.ok(r.statusCode === 200 || r.statusCode === 201, `Unexpected status ${r.statusCode}`);
      ids.add(r.json().order.id);
    }
    assert.equal(ids.size, 1);

    const dbRows = await app.db
      .select()
      .from(orders)
      .where(eq(orders.idempotencyKey, sharedKey));
    assert.equal(dbRows.length, 1);
  });

  it("Layer 1 HMAC verify settles order, hides pickupPin from shopkeeper/other users, and enforces PIN on /collect", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-l1-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1-2" },
      },
    });
    assert.equal(create.statusCode, 201);
    const { order, checkout } = create.json();

    // Forged signature must fail with 401
    const badSig = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerAToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: `pay_forged_${suffix}`,
        razorpaySignature: "0".repeat(64),
      },
    });
    assert.equal(badSig.statusCode, 401);

    // Valid HMAC signature settles order
    const payId = `pay_l1_${suffix}`;
    const sig = computeCheckoutSignature(checkout.gatewayOrderId, payId);
    const verify = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerAToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: payId,
        razorpaySignature: sig,
      },
    });
    assert.equal(verify.statusCode, 200);
    const vBody = verify.json();
    assert.equal(vBody.orderStatus, "QUEUED");
    assert.ok(typeof vBody.dailyTokenNo === "number" && vBody.dailyTokenNo >= 1);
    assert.match(vBody.pickupPin, /^\d{4}$/);

    // Customer B gets 403 IDOR
    const idorRead = await app.inject({
      method: "GET",
      url: `/orders/${order.id}`,
      headers: { authorization: `Bearer ${customerBToken}` },
    });
    assert.equal(idorRead.statusCode, 403);

    // Shopkeeper A can read order, but NEVER sees pickupPin
    const shopRead = await app.inject({
      method: "GET",
      url: `/orders/${order.id}`,
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
    });
    assert.equal(shopRead.statusCode, 200);
    assert.equal(shopRead.json().order.pickupPin, undefined);

    // Wrong PIN blocked with 403
    const wrongPin = vBody.pickupPin === "0000" ? "9999" : "0000";
    const badCollect = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/collect`,
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
      payload: { pickupPin: wrongPin },
    });
    assert.equal(badCollect.statusCode, 403);

    // Correct PIN marks COLLECTED
    const okCollect = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/collect`,
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
      payload: { pickupPin: vBody.pickupPin },
    });
    assert.equal(okCollect.statusCode, 200);
    assert.equal(okCollect.json().order.status, "COLLECTED");
  });

  it("Bug 02 defense: 10 concurrent paid orders at same shop mint 10 unique sequential daily tokens", async () => {
    // Create 10 orders first
    const createdOrders: Array<{ order: { id: string }; checkout: { gatewayOrderId: string } }> = [];
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({
        method: "POST",
        url: "/orders",
        headers: {
          authorization: `Bearer ${customerAToken}`,
          "idempotency-key": `idem-conc-${suffix}-${i}`,
        },
        payload: {
          shopId: shopAId,
          printerId: printerAId,
          documentId: docAId,
          printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
        },
      });
      assert.equal(r.statusCode, 201);
      createdOrders.push(r.json());
    }

    // Settle all 10 concurrently
    const settleCalls = createdOrders.map((item, i) => {
      const payId = `pay_conc_${suffix}_${i}`;
      const sig = computeCheckoutSignature(item.checkout.gatewayOrderId, payId);
      return app.inject({
        method: "POST",
        url: `/orders/${item.order.id}/verify-payment`,
        headers: { authorization: `Bearer ${customerAToken}` },
        payload: {
          razorpayOrderId: item.checkout.gatewayOrderId,
          razorpayPaymentId: payId,
          razorpaySignature: sig,
        },
      });
    });

    const settled = await Promise.all(settleCalls);
    const tokens = settled.map((r) => {
      assert.equal(r.statusCode, 200);
      return r.json().dailyTokenNo as number;
    });

    const uniqueTokens = new Set(tokens);
    assert.equal(uniqueTokens.size, 10);
    const sorted = [...tokens].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      assert.equal(sorted[i], sorted[i - 1] + 1);
    }
  });

  it("Bug 01 Layer 2: Razorpay raw-body webhook blocks forged HMAC and is strictly idempotent on replay", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-wh-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1-2" },
      },
    });
    const { order, checkout } = create.json();

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_wh_${suffix}`,
            order_id: checkout.gatewayOrderId,
            amount: order.totalPaise,
            method: "upi",
          },
        },
      },
    });

    // Forged signature rejected
    const forged = await app.inject({
      method: "POST",
      url: "/webhooks/razorpay",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": "bad_sig",
      },
      payload: webhookPayload,
    });
    assert.equal(forged.statusCode, 401);

    const validSig = computeWebhookSignature(webhookPayload);

    // First delivery settles order
    const first = await app.inject({
      method: "POST",
      url: "/webhooks/razorpay",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": validSig,
      },
      payload: webhookPayload,
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().result, "SETTLED");

    // Exact replay is idempotent (no duplicate ledger entries)
    const replay = await app.inject({
      method: "POST",
      url: "/webhooks/razorpay",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": validSig,
      },
      payload: webhookPayload,
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().result, "ALREADY_SETTLED");

    const ledgerRows = await app.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orderId, order.id));
    // Exactly 1 ORDER_CREDIT + 1 PLATFORM_FEE_DEBIT
    assert.equal(ledgerRows.length, 2);
  });

  it("Bug 01 Layer 3: 60s reconciliation auto-recovers PAYMENT_PENDING order captured at gateway", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-rec-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    const { order, checkout } = create.json();

    // Simulate customer closing browser after UPI payment captured at Razorpay 2 minutes ago
    const twoMinAgo = new Date(Date.now() - 120_000);
    await app.db.update(orders).set({ createdAt: twoMinAgo }).where(eq(orders.id, order.id));

    registerMockGatewayPayment({
      id: `pay_rec_${suffix}`,
      order_id: checkout.gatewayOrderId,
      amount: order.totalPaise,
      status: "captured",
      method: "upi",
    });

    const summary = await reconcileStaleOrders(app.db, { minAgeSeconds: 60 });
    assert.ok(summary.reconciled >= 1);

    const [recovered] = await app.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(recovered.status, "QUEUED");
    assert.ok(recovered.dailyTokenNo !== null);
  });

  it("refunds a paid order with append-only ledger reversal and blocks double-refund", async () => {
    // Use a fresh shop so netBalancePaise starts at 0 and returns to 0 cleanly
    const sRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
      payload: {
        name: "Kothrud Refund Test Shop",
        address: "Kothrud, Pune",
        city: "Pune",
        latitude: 18.5074,
        longitude: 73.8077,
      },
    });
    const shopBId = sRes.json().shop.id;
    await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopBId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true, commissionBps: 500 },
    });
    const openShopB = await app.inject({
      method: "PATCH",
      url: `/shops/${shopBId}/status`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
      payload: { isAcceptingOrders: true },
    });
    assert.equal(openShopB.statusCode, 200);
    const pRes = await app.inject({
      method: "POST",
      url: `/shops/${shopBId}/printers`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
      payload: {
        osPrinterName: "Canon LBP2900",
        displayName: "B&W Laser",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: false, supportsDuplex: false, ppm: 12 },
        pricingJson: { bwSinglePaise: 200 },
      },
    });
    const printerBId = pRes.json().printer.id;

    const oRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-ref-${suffix}`,
      },
      payload: {
        shopId: shopBId,
        printerId: printerBId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "ALL" },
      },
    });
    const { order, checkout } = oRes.json();

    const payId = `pay_ref_${suffix}`;
    await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerAToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: payId,
        razorpaySignature: computeCheckoutSignature(checkout.gatewayOrderId, payId),
      },
    });

    // Balance should be shopNetPaise (950 paise for 1000 paise order @ 5% fee)
    const ledgerBefore = await app.inject({
      method: "GET",
      url: `/shops/${shopBId}/ledger`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
    });
    assert.equal(ledgerBefore.statusCode, 200);
    assert.equal(ledgerBefore.json().netBalancePaise, 950);

    // Shopkeeper B refunds order
    const refund1 = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/refund`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
      payload: { reason: "Paper jam during printing" },
    });
    assert.equal(refund1.statusCode, 200);

    // Double refund blocked with 409
    const refund2 = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/refund`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
      payload: { reason: "Duplicate attempt" },
    });
    assert.equal(refund2.statusCode, 409);

    // Net balance returns cleanly to 0 with 3 append-only entries
    const ledgerAfter = await app.inject({
      method: "GET",
      url: `/shops/${shopBId}/ledger`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
    });
    assert.equal(ledgerAfter.json().netBalancePaise, 0);
    assert.equal(ledgerAfter.json().entries.length, 3);
  });

  it("blocks cross-user document hijacking and cross-shopkeeper IDOR on orders", async () => {
    // Customer B cannot order using Customer A's document
    const docHijack = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerBToken}`,
        "idempotency-key": `idem-hijack-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    assert.equal(docHijack.statusCode, 403);

    // Shopkeeper B cannot view Shop A's ledger
    const ledgerIdor = await app.inject({
      method: "GET",
      url: `/shops/${shopAId}/ledger`,
      headers: { authorization: `Bearer ${shopkeeperBToken}` },
    });
    assert.equal(ledgerIdor.statusCode, 403);
  });

  it("returns 400 Bad Request (never 500) on malformed UUIDs across order and ledger routes", async () => {
    const r1 = await app.inject({
      method: "GET",
      url: "/orders/not-a-valid-uuid",
      headers: { authorization: `Bearer ${customerAToken}` },
    });
    assert.equal(r1.statusCode, 400);

    const r2 = await app.inject({
      method: "GET",
      url: "/shops/not-a-valid-uuid/ledger",
      headers: { authorization: `Bearer ${shopkeeperAToken}` },
    });
    assert.equal(r2.statusCode, 400);
  });

  it("blocks reusing an Idempotency-Key with a different order payload (409 Conflict)", async () => {
    const key = `idem-mismatch-${suffix}`;
    const first = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": key,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    assert.equal(first.statusCode, 201);

    const second = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": key,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "COLOR", duplex: true, copies: 5, paperSize: "A4", pageRange: "ALL" },
      },
    });
    assert.equal(second.statusCode, 409);
  });

  it("records LATE_PAYMENT_CONFLICT audit log when webhook captures payment on an already CANCELLED order", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-late-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    assert.equal(create.statusCode, 201);
    const { order, checkout } = create.json();

    // Simulate order expiring to CANCELLED after 30 minutes
    await app.db.update(orders).set({ status: "CANCELLED" }).where(eq(orders.id, order.id));

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_late_${suffix}`,
            order_id: checkout.gatewayOrderId,
            amount: order.totalPaise,
            method: "upi",
          },
        },
      },
    });
    const sig = computeWebhookSignature(payload);

    const wh = await app.inject({
      method: "POST",
      url: "/webhooks/razorpay",
      headers: { "content-type": "application/json", "x-razorpay-signature": sig },
      payload,
    });
    assert.equal(wh.statusCode, 200);
    assert.equal(wh.json().result, "LATE_PAYMENT_NEEDS_REFUND");

    const logs = await app.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.targetId, order.id));
    assert.ok(logs.some((l) => l.action === "LATE_PAYMENT_CONFLICT"));
  });

  it("enforces transactional FOR UPDATE between /collect and /refund so refunded order cannot be collected", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `idem-race-cr-${suffix}`,
      },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    const { order, checkout } = create.json();
    const payId = `pay_race_cr_${suffix}`;
    const verify = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerAToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: payId,
        razorpaySignature: computeCheckoutSignature(checkout.gatewayOrderId, payId),
      },
    });
    const { pickupPin } = verify.json();

    // Fire /refund and /collect concurrently — strictly one must succeed, the other must get 409
    const [refRes, colRes] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/orders/${order.id}/refund`,
        headers: { authorization: `Bearer ${shopkeeperAToken}` },
        payload: { reason: "Concurrent refund test" },
      }),
      app.inject({
        method: "POST",
        url: `/orders/${order.id}/collect`,
        headers: { authorization: `Bearer ${shopkeeperAToken}` },
        payload: { pickupPin },
      }),
    ]);

    const statuses = [refRes.statusCode, colRes.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
  });
});
