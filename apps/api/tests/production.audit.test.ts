import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { documents, printers, shops, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { registerMockGatewayPayment } from "../src/lib/razorpay.ts";

describe("Step 17 SDE-3 Production Audit: Paper Stock Race & Instant UPI Reconcile", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let shopId: string;
  let printerId: string;
  let customerAToken: string;
  let customerAId: string;
  let customerBToken: string;
  let customerBId: string;
  let docAId: string;
  let docBId: string;

  async function seedReadyPdf(ownerId: string, pages: number): Promise<string> {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage([595, 842]);
    const bytes = await pdf.save();
    const key = `uploads/audit_${Date.now()}_${Math.random().toString(36).slice(2)}.pdf`;
    const [doc] = await app.db
      .insert(documents)
      .values({
        userId: ownerId,
        originalFilename: "audit.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: bytes.length,
        originalS3Key: key,
        convertedPdfS3Key: key,
        pageCount: pages,
        conversionStatus: "READY",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    return doc.id;
  }

  before(async () => {
    app = await buildApp();
    const ts = Date.now();

    const skRes = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: "Audit Shopkeeper",
        email: `sk_audit_${ts}@printflow.in`,
        password: "Password@123",
        role: "SHOPKEEPER",
      },
    });
    const skToken = skRes.json().accessToken;

    const shopRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${skToken}` },
      payload: {
        name: `Audit Copy Center ${ts}`,
        address: "FC Road, Pune",
        city: "Pune",
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });
    shopId = shopRes.json().shop.id;
    await app.db.update(shops).set({ isApproved: true, isAcceptingOrders: true }).where(eq(shops.id, shopId));

    const prRes = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/printers`,
      headers: { authorization: `Bearer ${skToken}` },
      payload: {
        osPrinterName: "HP LaserJet Audit", displayName: "Limited-Paper LaserJet",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: false, supportsDuplex: false, ppm: 30 },
        pricingJson: { bwSinglePaise: 200 },
        paperStockRemaining: 10,
      },
    });
    printerId = prRes.json().printer.id;

    const cARes = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: "Customer A",
        email: `custA_${ts}@printflow.in`,
        password: "Password@123",
      },
    });
    customerAToken = cARes.json().accessToken;
    customerAId = cARes.json().user.id;

    const cBRes = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: "Customer B",
        email: `custB_${ts}@printflow.in`,
        password: "Password@123",
      },
    });
    customerBToken = cBRes.json().accessToken;
    customerBId = cBRes.json().user.id;

    docAId = await seedReadyPdf(customerAId, 6);
    docBId = await seedReadyPdf(customerBId, 6);
  });

  after(async () => {
    await app.close();
  });

  it("blocks paper-stock overselling under 5 concurrent 6-sheet orders on 10 remaining sheets, then restores stock on cancel", async () => {
    const reqs = Array.from({ length: 5 }, (_, idx) => {
      const isA = idx % 2 === 0;
      return app.inject({
        method: "POST",
        url: "/orders",
        headers: {
          authorization: `Bearer ${isA ? customerAToken : customerBToken}`,
          "idempotency-key": `race-stock-${Date.now()}-${idx}`,
        },
        payload: {
          shopId,
          printerId,
          documentId: isA ? docAId : docBId,
          printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4" },
        },
      });
    });

    const responses = await Promise.all(reqs);
    const created = responses.filter((r) => r.statusCode === 201);
    const rejected = responses.filter((r) => r.statusCode === 409);

    assert.equal(created.length, 1, "Strictly 1 of 5 concurrent 6-sheet orders should win 10 remaining sheets");
    assert.equal(rejected.length, 4, "Remaining 4 concurrent orders must fail cleanly with 409 Conflict");

    const [afterWin] = await app.db.select().from(printers).where(eq(printers.id, printerId)).limit(1);
    assert.equal(afterWin.paperStockRemaining, 4, "Remaining paper stock must be exactly 4");

    // Cancel the winning unpaid order and verify atomic stock restoration (and no double-restore)
    const winnerOrder = created[0].json().order;
    const winnerToken = winnerOrder.customerId === customerAId ? customerAToken : customerBToken;

    const cancel1 = await app.inject({
      method: "POST",
      url: `/orders/${winnerOrder.id}/cancel-request`,
      headers: { authorization: `Bearer ${winnerToken}` },
      payload: { reason: "Changed mind" },
    });
    assert.equal(cancel1.statusCode, 200);
    assert.equal(cancel1.json().cancelledImmediately, true);

    const [afterRestore] = await app.db.select().from(printers).where(eq(printers.id, printerId)).limit(1);
    assert.equal(afterRestore.paperStockRemaining, 10, "Paper stock must be restored to 10 on unpaid cancel");

    const cancel2 = await app.inject({
      method: "POST",
      url: `/orders/${winnerOrder.id}/cancel-request`,
      headers: { authorization: `Bearer ${winnerToken}` },
      payload: { reason: "Retry cancel" },
    });
    assert.equal(cancel2.statusCode, 409, "Second cancel must be rejected so stock is never double-restored");

    const [afterDoubleCancel] = await app.db.select().from(printers).where(eq(printers.id, printerId)).limit(1);
    assert.equal(afterDoubleCancel.paperStockRemaining, 10);
  });

  it("instantly reconciles a captured UPI payment via POST /orders/:id/check-payment and blocks cross-user IDOR", async () => {
    const orderRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerAToken}`,
        "idempotency-key": `reconcile-check-${Date.now()}`,
      },
      payload: {
        shopId,
        printerId,
        documentId: docAId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4" },
      },
    });
    assert.equal(orderRes.statusCode, 201);
    const { order, checkout } = orderRes.json();

    // Cross-user IDOR check: Customer B cannot check Customer A's payment
    const idorRes = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/check-payment`,
      headers: { authorization: `Bearer ${customerBToken}` },
    });
    assert.equal(idorRes.statusCode, 403);

    // Simulate customer paid in UPI app, browser closed, webhook not yet delivered
    registerMockGatewayPayment({
      id: `pay_audit_${Date.now()}`,
      order_id: checkout.gatewayOrderId,
      amount: checkout.amountPaise,
      status: "captured",
      method: "upi",
    });

    const checkRes = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/check-payment`,
      headers: { authorization: `Bearer ${customerAToken}` },
    });
    assert.equal(checkRes.statusCode, 200);
    const body = checkRes.json();
    assert.equal(body.reconciled, true);
    assert.equal(body.orderStatus, "QUEUED");
    assert.ok(body.dailyTokenNo >= 1);
    assert.match(String(body.pickupPin), /^\d{4}$/);
  });
});
