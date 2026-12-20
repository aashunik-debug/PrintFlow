import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { printJobs, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { creditWallet } from "../src/lib/wallet.ts";

describe("Step 13 Customer Full Loop: Wallet, Repeat Print, Cancel, Pickup QR & Support Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  let customerToken = "";
  let customerId = "";
  let otherCustomerToken = "";
  let shopkeeperToken = "";
  let adminToken = "";
  let shopId = "";
  let printerId = "";

  const uid = () => crypto.randomBytes(4).toString("hex");

  async function makePdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
    return Buffer.from(await doc.save());
  }

  async function registerUser(role: "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN") {
    const email = `s13-${role.toLowerCase()}-${uid()}@printflow.test`;
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: `Step13 ${role}`,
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

  async function uploadReadyPdf(token: string, pages: number, filename: string): Promise<string> {
    const bytes = await makePdf(pages);
    const presign = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${token}` },
      payload: { filename, mimeType: "application/pdf", fileSizeBytes: bytes.length },
    });
    assert.equal(presign.statusCode, 201);
    const { documentId, uploadUrl } = presign.json();
    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    const put = await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: bytes,
    });
    assert.equal(put.statusCode, 200);
    const comp = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(comp.statusCode, 200);
    return documentId as string;
  }

  async function createPendingOrder(token: string, documentId: string) {
    const res = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${token}`,
        "idempotency-key": `ord-${uid()}`,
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
    assert.equal(res.statusCode, 201);
    return res.json().order as { id: string; orderCode: string; totalPaise: number };
  }

  before(async () => {
    app = await buildApp();
    const c1 = await registerUser("CUSTOMER");
    customerToken = c1.token;
    customerId = c1.userId;

    otherCustomerToken = (await registerUser("CUSTOMER")).token;
    shopkeeperToken = (await registerUser("SHOPKEEPER")).token;
    adminToken = (await registerUser("SUPER_ADMIN")).token;

    const sRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        name: `Step13 Campus Prints ${uid()}`,
        address: "Kothrud, Pune",
        city: "Pune",
        latitude: 18.5074,
        longitude: 73.8077,
      },
    });
    assert.equal(sRes.statusCode, 201);
    shopId = sRes.json().shop.id;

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
        osPrinterName: "Canon_Wallet_Laser",
        displayName: "Canon LaserJet Pro",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: false, supportsDuplex: true, ppm: 25 },
        pricingJson: { bwSinglePaise: 200, bwDuplexPaise: 150 },
      },
    });
    assert.equal(pRes.statusCode, 201);
    printerId = pRes.json().printer.id;
  });

  after(async () => {
    await app.close();
  });

  it("prevents wallet double-spend under concurrent checkouts (FOR UPDATE) and dispatches print job", async () => {
    // Credit exactly Rs. 5.00 (500 paise) idempotently (replay must not double credit)
    const idem = `refund-credit-${uid()}`;
    const first = await creditWallet(app.db, {
      userId: customerId,
      type: "REFUND_CREDIT",
      amountPaise: 500,
      idempotencyKey: idem,
      note: "Failed print instant credit",
    });
    const replay = await creditWallet(app.db, {
      userId: customerId,
      type: "REFUND_CREDIT",
      amountPaise: 500,
      idempotencyKey: idem,
    });
    assert.equal(first.credited, true);
    assert.equal(replay.credited, false);
    assert.equal(replay.balancePaise, 500);

    // Create TWO Rs. 4.00 (400 paise) orders and fire wallet checkout simultaneously
    const docId = await uploadReadyPdf(customerToken, 2, "lab-manual.pdf");
    const ordA = await createPendingOrder(customerToken, docId);
    const ordB = await createPendingOrder(customerToken, docId);
    assert.equal(ordA.totalPaise, 400);
    assert.equal(ordB.totalPaise, 400);

    const [resA, resB] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/orders/${ordA.id}/pay-wallet`,
        headers: { authorization: `Bearer ${customerToken}` },
      }),
      app.inject({
        method: "POST",
        url: `/orders/${ordB.id}/pay-wallet`,
        headers: { authorization: `Bearer ${customerToken}` },
      }),
    ]);

    const statuses = [resA.statusCode, resB.statusCode].sort();
    assert.deepEqual(statuses, [200, 402]);

    const winner = resA.statusCode === 200 ? resA.json() : resB.json();
    assert.equal(winner.order.status, "PAID");
    assert.ok(/^\d{4}$/.test(winner.pickupPin));
    assert.equal(winner.remainingBalancePaise, 100);

    // Verify wallet balance endpoint reflects Rs. 1.00 (100 paise)
    const wal = await app.inject({
      method: "GET",
      url: "/wallet",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(wal.statusCode, 200);
    assert.equal(wal.json().balancePaise, 100);

    // Verify QUEUED print job was created for winning order
    const jobs = await app.db
      .select()
      .from(printJobs)
      .where(eq(printJobs.orderId, winner.order.id));
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "DISPATCHED");

    // Verify customer pickup QR endpoint works ONLY for owner
    const qrOwner = await app.inject({
      method: "GET",
      url: `/orders/${winner.order.id}/pickup-qr`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(qrOwner.statusCode, 200);
    assert.equal(qrOwner.json().pickupPin, winner.pickupPin);
    assert.equal(qrOwner.json().qrPayload, `PF-PICKUP:${winner.order.id}:${winner.pickupPin}`);

    const qrShopkeeper = await app.inject({
      method: "GET",
      url: `/orders/${winner.order.id}/pickup-qr`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(qrShopkeeper.statusCode, 403);
  });

  it("supports repeat printing with fresh server pricing and blocks deleted documents (410 Gone)", async () => {
    const docId = await uploadReadyPdf(customerToken, 3, "repeat-notes.pdf");
    const orig = await createPendingOrder(customerToken, docId);

    // Cross-user repeat blocked
    const idor = await app.inject({
      method: "POST",
      url: `/orders/${orig.id}/repeat`,
      headers: {
        authorization: `Bearer ${otherCustomerToken}`,
        "idempotency-key": `rep-idor-${uid()}`,
      },
    });
    assert.equal(idor.statusCode, 404);

    // Owner repeats order
    const rep = await app.inject({
      method: "POST",
      url: `/orders/${orig.id}/repeat`,
      headers: {
        authorization: `Bearer ${customerToken}`,
        "idempotency-key": `rep-ok-${uid()}`,
      },
    });
    assert.equal(rep.statusCode, 201);
    assert.equal(rep.json().repeatedFromOrderId, orig.id);
    assert.equal(rep.json().order.totalPaise, 600);
    assert.ok(rep.json().checkout.gatewayOrderId);

    // Cancel pending orders so document can be deleted cleanly, then verify 410 Gone on repeat
    await app.inject({
      method: "POST",
      url: `/orders/${orig.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    await app.inject({
      method: "POST",
      url: `/orders/${rep.json().order.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
    });

    const delDoc = await app.inject({
      method: "DELETE",
      url: `/documents/${docId}`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(delDoc.statusCode, 200);

    const repDeleted = await app.inject({
      method: "POST",
      url: `/orders/${orig.id}/repeat`,
      headers: {
        authorization: `Bearer ${customerToken}`,
        "idempotency-key": `rep-del-${uid()}`,
      },
    });
    assert.equal(repDeleted.statusCode, 410);
  });

  it("cancels unpaid orders immediately, opens refund ticket for paid orders, and handles support tickets", async () => {
    const docId = await uploadReadyPdf(customerToken, 1, "cancel-test.pdf");
    const unpaid = await createPendingOrder(customerToken, docId);

    // Immediate cancel on PAYMENT_PENDING
    const cancelUnpaid = await app.inject({
      method: "POST",
      url: `/orders/${unpaid.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { reason: "Uploaded wrong file" },
    });
    assert.equal(cancelUnpaid.statusCode, 200);
    assert.equal(cancelUnpaid.json().cancelledImmediately, true);

    // Repeat cancel on CANCELLED -> 409
    const cancelAgain = await app.inject({
      method: "POST",
      url: `/orders/${unpaid.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(cancelAgain.statusCode, 409);

    // Pay an order via wallet, then request cancellation -> 202 REFUND_REQUEST ticket
    await creditWallet(app.db, {
      userId: customerId,
      type: "PROMO_CREDIT",
      amountPaise: 500,
      idempotencyKey: `promo-${uid()}`,
    });
    const toPay = await createPendingOrder(customerToken, docId);
    const paid = await app.inject({
      method: "POST",
      url: `/orders/${toPay.id}/pay-wallet`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(paid.statusCode, 200);

    const cancelPaid = await app.inject({
      method: "POST",
      url: `/orders/${toPay.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { reason: "Paper jam at counter, need refund" },
    });
    assert.equal(cancelPaid.statusCode, 202);
    assert.equal(cancelPaid.json().cancelledImmediately, false);
    assert.equal(cancelPaid.json().ticket.category, "REFUND_REQUEST");

    // Support ticket creation + cross-user order IDOR block
    const idorTicket = await app.inject({
      method: "POST",
      url: "/support/tickets",
      headers: { authorization: `Bearer ${otherCustomerToken}` },
      payload: {
        orderId: toPay.id,
        category: "PAYMENT_DISPUTE",
        subject: "Trying to hijack ticket",
        description: "Should be blocked by ownership check",
      },
    });
    assert.equal(idorTicket.statusCode, 403);

    const myTicket = await app.inject({
      method: "POST",
      url: "/support/tickets",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        orderId: toPay.id,
        category: "PRINT_QUALITY",
        subject: "Slight ink smudge on page 1",
        description: "Requesting review from PrintFlow support team",
      },
    });
    assert.equal(myTicket.statusCode, 201);

    const mine = await app.inject({
      method: "GET",
      url: "/support/tickets/mine",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(mine.statusCode, 200);
    assert.ok(mine.json().tickets.length >= 2);
  });

  it("blocks wallet payment when shop pauses orders (zero debit) and deduplicates cancel-request tickets", async () => {
    const docId = await uploadReadyPdf(customerToken, 1, "pause-guard.pdf");
    const pending = await createPendingOrder(customerToken, docId);

    // Pause shop before wallet checkout
    await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/status`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { isAcceptingOrders: false },
    });

    const balBefore = (
      await app.inject({
        method: "GET",
        url: "/wallet",
        headers: { authorization: `Bearer ${customerToken}` },
      })
    ).json().balancePaise;

    const blockedPay = await app.inject({
      method: "POST",
      url: `/orders/${pending.id}/pay-wallet`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(blockedPay.statusCode, 409);

    const balAfter = (
      await app.inject({
        method: "GET",
        url: "/wallet",
        headers: { authorization: `Bearer ${customerToken}` },
      })
    ).json().balancePaise;
    assert.equal(balAfter, balBefore);

    // Re-open shop, pay via wallet, and fire cancel-request twice -> strictly 1 ticket
    await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/status`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { isAcceptingOrders: true },
    });
    const paid = await app.inject({
      method: "POST",
      url: `/orders/${pending.id}/pay-wallet`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(paid.statusCode, 200);

    const r1 = await app.inject({
      method: "POST",
      url: `/orders/${pending.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { reason: "First request" },
    });
    const r2 = await app.inject({
      method: "POST",
      url: `/orders/${pending.id}/cancel-request`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { reason: "Duplicate click" },
    });
    assert.equal(r1.statusCode, 202);
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.json().alreadyRequested, true);
    assert.equal(r2.json().ticket.id, r1.json().ticket.id);
  });

  it("returns 404 (never 500) on non-existent shopId in /support/tickets and handles concurrent repeat cleanly", async () => {
    const missingShop = await app.inject({
      method: "POST",
      url: "/support/tickets",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        shopId: crypto.randomUUID(),
        category: "PRINTER_ISSUE",
        subject: "Unknown shop test",
        description: "Must return 404 cleanly instead of FK 500",
      },
    });
    assert.equal(missingShop.statusCode, 404);

    const docId = await uploadReadyPdf(customerToken, 1, "race-repeat.pdf");
    const orig = await createPendingOrder(customerToken, docId);
    const sharedKey = `race-rep-${uid()}`;
    const [a, b] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/orders/${orig.id}/repeat`,
        headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": sharedKey },
      }),
      app.inject({
        method: "POST",
        url: `/orders/${orig.id}/repeat`,
        headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": sharedKey },
      }),
    ]);
    assert.ok([200, 201].includes(a.statusCode));
    assert.ok([200, 201].includes(b.statusCode));
    assert.equal(a.json().order.id, b.json().order.id);
  });
});
