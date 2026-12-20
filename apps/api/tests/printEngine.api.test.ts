import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { computeCheckoutSignature } from "../src/lib/razorpay.ts";
import { calculateOrderPrice } from "../src/lib/pricing.ts";
import { encodeQrMatrix } from "../src/lib/qrEncoder.ts";

describe("Step 12 Advanced Print, Quote/ETA, Merge, Invoice & QR Poster Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  let customerToken = "";
  let otherCustomerToken = "";
  let shopkeeperToken = "";
  let otherShopkeeperToken = "";
  let adminToken = "";
  let shopId = "";
  let printerId = "";

  const uid = () => crypto.randomBytes(4).toString("hex");

  async function makePdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) {
      doc.addPage([595, 842]);
    }
    return Buffer.from(await doc.save());
  }

  async function registerUser(role: "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN") {
    const email = `s12-${role.toLowerCase()}-${uid()}@printflow.test`;
    const reg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: `Step12 ${role}`,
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
      return login.json().accessToken as string;
    }
    return body.accessToken as string;
  }

  async function uploadReadyPdf(token: string, pages: number, filename: string): Promise<string> {
    const bytes = await makePdf(pages);
    const presign = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        filename,
        mimeType: "application/pdf",
        fileSizeBytes: bytes.length,
      },
    });
    assert.equal(presign.statusCode, 201);
    const { documentId, uploadUrl } = presign.json();

    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    const putRes = await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: bytes,
    });
    assert.equal(putRes.statusCode, 200);

    const complete = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(complete.statusCode, 200);
    assert.equal(complete.json().document.pageCount, pages);
    return documentId as string;
  }

  before(async () => {
    app = await buildApp();
    customerToken = await registerUser("CUSTOMER");
    otherCustomerToken = await registerUser("CUSTOMER");
    shopkeeperToken = await registerUser("SHOPKEEPER");
    otherShopkeeperToken = await registerUser("SHOPKEEPER");
    adminToken = await registerUser("SUPER_ADMIN");

    const sRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        name: `Step12 Print Hub ${uid()}`,
        address: "JM Road, Pune",
        city: "Pune",
        latitude: 18.521,
        longitude: 73.845,
      },
    });
    assert.equal(sRes.statusCode, 201);
    shopId = sRes.json().shop.id;

    const appRes = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true },
    });
    assert.equal(appRes.statusCode, 200);

    const openRes = await app.inject({
      method: "PATCH",
      url: `/shops/${shopId}/status`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: { isAcceptingOrders: true },
    });
    assert.equal(openRes.statusCode, 200);

    const pRes = await app.inject({
      method: "POST",
      url: `/shops/${shopId}/printers`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
      payload: {
        osPrinterName: "HP_A3_Pro",
        displayName: "HP LaserJet A3 Pro",
        capabilitiesJson: {
          paperSizes: ["A4", "A3", "A2"],
          supportsColor: true,
          supportsDuplex: true,
          ppm: 20,
        },
        pricingJson: {
          bwSinglePaise: 200,
          bwDuplexPaise: 150,
          colorSinglePaise: 1000,
          colorDuplexPaise: 800,
        },
      },
    });
    assert.equal(pRes.statusCode, 201);
    printerId = pRes.json().printer.id;
  });

  after(async () => {
    await app.close();
  });

  it("calculates exact A3/A2/A1 multipliers and 2-Up / 4-Up N-Up cost savings", () => {
    const base = {
      docPageCount: 8,
      capabilities: {
        paperSizes: ["A4", "A3", "A2", "A1"],
        supportsColor: true,
        supportsDuplex: true,
      },
      pricing: { bwSinglePaise: 200, bwDuplexPaise: 150 },
      commissionBps: 500,
    };

    // 8 pages, 4-Up, A4, single-sided -> 2 impression sides * 200 paise = 400 paise (75% saved!)
    const fourUp = calculateOrderPrice({
      ...base,
      config: {
        colorMode: "BW",
        duplex: false,
        copies: 1,
        paperSize: "A4",
        orientation: "LANDSCAPE",
        pagesPerSheet: 4,
        pageRange: "ALL",
      },
    });
    assert.equal(fourUp.impressionSidesPerCopy, 2);
    assert.equal(fourUp.totalSheets, 2);
    assert.equal(fourUp.totalPaise, 400);

    // 8 pages, 2-Up, A3 (2x multiplier), duplex -> 4 impression sides -> 2 sheets; 4 * (150*2) = 1200 paise
    const a3TwoUp = calculateOrderPrice({
      ...base,
      config: {
        colorMode: "BW",
        duplex: true,
        copies: 1,
        paperSize: "A3",
        orientation: "PORTRAIT",
        pagesPerSheet: 2,
        pageRange: "ALL",
      },
    });
    assert.equal(a3TwoUp.paperSizeMultiplier, 2);
    assert.equal(a3TwoUp.impressionSidesPerCopy, 4);
    assert.equal(a3TwoUp.sheetsPerCopy, 2);
    assert.equal(a3TwoUp.unitPricePaise, 300);
    assert.equal(a3TwoUp.totalPaise, 1200);
  });

  it("returns live pre-order quote and queue-based ETA via POST /orders/quote", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/orders/quote",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        shopId,
        printerId,
        pageCount: 10,
        printConfig: {
          colorMode: "BW",
          duplex: true,
          copies: 2,
          paperSize: "A3",
          orientation: "LANDSCAPE",
          pagesPerSheet: 2,
          pageRange: "ALL",
        },
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.quote.impressionSidesPerCopy, 5);
    assert.equal(body.quote.sheetsPerCopy, 3);
    assert.equal(body.quote.totalSheets, 6);
    assert.equal(body.quote.totalPaise, 3000); // 5 sides * 2 copies * (150 * 2)
    assert.equal(body.eta.ppm, 20);
    assert.ok(body.eta.estimatedWaitMinutes >= 1);
    assert.equal(body.eta.busynessLabel, "FAST");
  });

  it("merges 2 PDFs in exact order via POST /documents/merge, blocks cross-user IDOR, and streams preview", async () => {
    const doc1 = await uploadReadyPdf(customerToken, 1, "notes-part1.pdf");
    const doc2 = await uploadReadyPdf(customerToken, 2, "notes-part2.pdf");
    const otherDoc = await uploadReadyPdf(otherCustomerToken, 1, "private.pdf");

    // Cross-user merge hijack must fail with 404
    const hijack = await app.inject({
      method: "POST",
      url: "/documents/merge",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { documentIds: [doc1, otherDoc] },
    });
    assert.equal(hijack.statusCode, 404);

    // Owner merges doc1 (1p) + doc2 (2p) -> 3p READY document
    const mergeRes = await app.inject({
      method: "POST",
      url: "/documents/merge",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { documentIds: [doc1, doc2], title: "Full-Lecture-Pack" },
    });
    assert.equal(mergeRes.statusCode, 201);
    const mergedDoc = mergeRes.json().document;
    assert.equal(mergedDoc.pageCount, 3);
    assert.equal(mergedDoc.originalFilename, "Full-Lecture-Pack.pdf");
    assert.equal(mergedDoc.conversionStatus, "READY");

    // Owner can stream verified PDF bytes for PDF.js preview
    const previewRes = await app.inject({
      method: "GET",
      url: `/documents/${mergedDoc.id}/preview-file`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(previewRes.headers["content-type"], "application/pdf");
    assert.ok(previewRes.rawPayload.subarray(0, 5).toString("ascii").startsWith("%PDF-"));

    // Cross-user preview blocked
    const idorPreview = await app.inject({
      method: "GET",
      url: `/documents/${mergedDoc.id}/preview-file`,
      headers: { authorization: `Bearer ${otherCustomerToken}` },
    });
    assert.equal(idorPreview.statusCode, 404);
  });

  it("blocks invoice before payment (409), blocks cross-user IDOR (403), and generates GST PDF after payment", async () => {
    const docId = await uploadReadyPdf(customerToken, 4, "assignment.pdf");
    const orderRes = await app.inject({
      method: "POST",
      url: "/orders",
      headers: {
        authorization: `Bearer ${customerToken}`,
        "idempotency-key": `inv-${uid()}`,
      },
      payload: {
        shopId,
        printerId,
        documentId: docId,
        printConfig: {
          colorMode: "BW",
          duplex: false,
          copies: 1,
          paperSize: "A4",
          orientation: "PORTRAIT",
          pagesPerSheet: 2,
          pageRange: "ALL",
        },
      },
    });
    assert.equal(orderRes.statusCode, 201);
    const { order, checkout } = orderRes.json();
    assert.equal(order.totalPaise, 400); // 4 pages at 2-Up = 2 impressions * 200 paise

    // Unpaid invoice blocked (409)
    const unpaidInv = await app.inject({
      method: "GET",
      url: `/orders/${order.id}/invoice`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(unpaidInv.statusCode, 409);

    // Complete Layer-1 HMAC payment
    const gatewayPaymentId = `pay_${uid()}`;
    const signature = computeCheckoutSignature(checkout.gatewayOrderId, gatewayPaymentId);

    const verifyRes = await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: gatewayPaymentId,
        razorpaySignature: signature,
      },
    });
    assert.equal(verifyRes.statusCode, 200);

    // Unrelated customer blocked (403)
    const idorInv = await app.inject({
      method: "GET",
      url: `/orders/${order.id}/invoice`,
      headers: { authorization: `Bearer ${otherCustomerToken}` },
    });
    assert.equal(idorInv.statusCode, 403);

    // Customer downloads valid PDF invoice
    const custInv = await app.inject({
      method: "GET",
      url: `/orders/${order.id}/invoice`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(custInv.statusCode, 200);
    assert.equal(custInv.headers["content-type"], "application/pdf");
    assert.ok(custInv.rawPayload.subarray(0, 5).toString("ascii").startsWith("%PDF-"));

    // Shop owner can also download invoice
    const shopInv = await app.inject({
      method: "GET",
      url: `/orders/${order.id}/invoice`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(shopInv.statusCode, 200);
  });

  it("generates 1-click printable A4 Counter QR Poster PDF and blocks cross-shopkeeper IDOR", async () => {
    const idor = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/qr-poster`,
      headers: { authorization: `Bearer ${otherShopkeeperToken}` },
    });
    assert.equal(idor.statusCode, 403);

    const poster = await app.inject({
      method: "GET",
      url: `/shops/${shopId}/qr-poster`,
      headers: { authorization: `Bearer ${shopkeeperToken}` },
    });
    assert.equal(poster.statusCode, 200);
    assert.equal(poster.headers["content-type"], "application/pdf");
    assert.ok(poster.rawPayload.subarray(0, 5).toString("ascii").startsWith("%PDF-"));
    assert.ok(poster.rawPayload.length > 1500);
  });

  it("encodes a valid ISO-18004 QR matrix (finder, timing, dark module) for shop deep-links", () => {
    const matrix = encodeQrMatrix("https://printflow.pages.dev/?shop=fc-road-prints-a1b2c3");
    const n = matrix.length;
    assert.ok(n >= 29 && (n - 21) % 4 === 0);
    // Top-left finder corners & center
    assert.equal(matrix[0][0], true);
    assert.equal(matrix[0][6], true);
    assert.equal(matrix[3][3], true);
    assert.equal(matrix[1][1], false);
    // Mandatory dark module at (n - 8, 8)
    assert.equal(matrix[n - 8][8], true);
    // Timing pattern alternating on row 6
    assert.equal(matrix[6][8], true);
    assert.equal(matrix[6][9], false);
  });

  it("flags offline printers in POST /orders/quote with isPrinterOnline=false and availabilityWarning", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/orders/quote",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        shopId,
        printerId,
        pageCount: 2,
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
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.isPrinterOnline, false);
    assert.ok(typeof body.availabilityWarning === "string" && body.availabilityWarning.includes("OFFLINE"));
  });
});
