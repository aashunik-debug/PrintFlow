import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { orders, printers, printJobs, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { computeCheckoutSignature } from "../src/lib/razorpay.ts";

async function makePdfBytes(pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([595, 842]);
  return Buffer.from(await pdf.save());
}

describe("Step 7 Print Agent Pairing, Heartbeat, SKIP LOCKED Dispatch & Revocation Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();

  let customerToken = "";
  let shopOwnerAToken = "";
  let shopOwnerBToken = "";
  let adminToken = "";

  let shopAId = "";
  let shopBId = "";
  let printerAId = "";
  let disabledPrinterId = "";
  let docId = "";

  let agentAKey = "";
  let agentAPairingId = "";
  let agentBKey = "";
  let claimedJobId = "";
  let claimedOrderId = "";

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

  before(async () => {
    app = await buildApp();
    customerToken = await registerAndPromote(`ag_cust_${suffix}@printflow.test`, "Agent Cust");
    shopOwnerAToken = await registerAndPromote(`ag_shopa_${suffix}@printflow.test`, "Shop A", "SHOPKEEPER");
    shopOwnerBToken = await registerAndPromote(`ag_shopb_${suffix}@printflow.test`, "Shop B", "SHOPKEEPER");
    adminToken = await registerAndPromote(`ag_admin_${suffix}@printflow.test`, "Admin 7", "SUPER_ADMIN");

    // Setup Shop A & Shop B
    const sA = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
      payload: { name: "Agent Test Shop A", address: "JM Road, Pune", city: "Pune", latitude: 18.52, longitude: 73.85 },
    });
    shopAId = sA.json().shop.id;
    await app.inject({
      method: "PATCH",
      url: `/admin/shops/${shopAId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true, commissionBps: 500 },
    });
    await app.inject({
      method: "PATCH",
      url: `/shops/${shopAId}/status`,
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
      payload: { isAcceptingOrders: true },
    });

    const p1 = await app.inject({
      method: "POST",
      url: `/shops/${shopAId}/printers`,
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
      payload: {
        osPrinterName: "HP LaserJet Pro M404dn",
        displayName: "Main Counter Laser",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: false, supportsDuplex: true, ppm: 38 },
        pricingJson: { bwSinglePaise: 200, bwDuplexPaise: 150 },
      },
    });
    printerAId = p1.json().printer.id;

    const p2 = await app.inject({
      method: "POST",
      url: `/shops/${shopAId}/printers`,
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
      payload: {
        osPrinterName: "Broken Epson",
        displayName: "Disabled Backup",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: false, supportsDuplex: false, ppm: 10 },
        pricingJson: { bwSinglePaise: 200 },
      },
    });
    disabledPrinterId = p2.json().printer.id;
    await app.db.update(printers).set({ status: "DISABLED" }).where(eq(printers.id, disabledPrinterId));

    const sB = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${shopOwnerBToken}` },
      payload: { name: "Agent Test Shop B", address: "Baner, Pune", city: "Pune", latitude: 18.56, longitude: 73.78 },
    });
    shopBId = sB.json().shop.id;

    // Upload a verified 2-page PDF
    const pdfBytes = await makePdfBytes(2);
    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { filename: "assignment.pdf", mimeType: "application/pdf", fileSizeBytes: pdfBytes.length },
    });
    docId = pre.json().documentId;
    const uploadPath = new URL(pre.json().uploadUrl).pathname + new URL(pre.json().uploadUrl).search;
    await app.inject({ method: "PUT", url: uploadPath, headers: { "content-type": "application/pdf" }, payload: pdfBytes });
    await app.inject({ method: "POST", url: `/documents/${docId}/complete`, headers: { authorization: `Bearer ${customerToken}` } });
  });

  after(async () => {
    await app.close();
  });

  it("mints a single-use pairing code and exchanges it for a 256-bit API key (blocks replay)", async () => {
    const mintA = await app.inject({
      method: "POST",
      url: `/shops/${shopAId}/agent-pairings`,
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
      payload: { machineName: "Shop-A-Counter-PC" },
    });
    assert.equal(mintA.statusCode, 201);
    const { pairingCode } = mintA.json();

    const pairA = await app.inject({
      method: "POST",
      url: "/agent/pair",
      payload: { pairingCode, machineName: "WIN11-COUNTER-01" },
    });
    assert.equal(pairA.statusCode, 200);
    agentAKey = pairA.json().apiKey;
    agentAPairingId = pairA.json().pairingId;
    assert.ok(agentAKey.startsWith("pfa_"));

    // Replay same pairing code must fail with 401
    const replay = await app.inject({
      method: "POST",
      url: "/agent/pair",
      payload: { pairingCode, machineName: "ATTACKER-PC" },
    });
    assert.equal(replay.statusCode, 401);

    // Pair Agent B for cross-shop isolation test
    const mintB = await app.inject({
      method: "POST",
      url: `/shops/${shopBId}/agent-pairings`,
      headers: { authorization: `Bearer ${shopOwnerBToken}` },
    });
    const pairB = await app.inject({
      method: "POST",
      url: "/agent/pair",
      payload: { pairingCode: mintB.json().pairingCode, machineName: "WIN11-SHOP-B" },
    });
    agentBKey = pairB.json().apiKey;
  });

  it("promotes reported Windows printers to ONLINE via heartbeat while leaving DISABLED printers untouched", async () => {
    const hb = await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentAKey },
      payload: {
        printers: [
          { osPrinterName: "HP LaserJet Pro M404dn", status: "ONLINE", paperStockRemaining: 450 },
          { osPrinterName: "Broken Epson", status: "ONLINE" },
        ],
      },
    });
    assert.equal(hb.statusCode, 200);
    assert.equal(hb.json().updatedPrinters, 1);

    const [active] = await app.db.select().from(printers).where(eq(printers.id, printerAId));
    const [disabled] = await app.db.select().from(printers).where(eq(printers.id, disabledPrinterId));
    assert.equal(active.status, "ONLINE");
    assert.equal(active.paperStockRemaining, 450);
    assert.equal(disabled.status, "DISABLED");
  });

  it("claims a paid print job strictly once under 5 concurrent polls (SKIP LOCKED), strips pickupPin, and serves PDF", async () => {
    // Create & pay 1 order at Shop A
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `idem-ag-${suffix}` },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "ALL" },
      },
    });
    const { order, checkout } = create.json();
    claimedOrderId = order.id;

    const payId = `pay_ag_${suffix}`;
    await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: payId,
        razorpaySignature: computeCheckoutSignature(checkout.gatewayOrderId, payId),
      },
    });

    // Fire 5 concurrent agent polls — strictly 1 must get the job, 4 must get null
    const polls = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({ method: "GET", url: "/agent/jobs/next", headers: { "x-agent-key": agentAKey } }),
      ),
    );
    const claimed = polls.map((p) => p.json().job).filter(Boolean);
    assert.equal(claimed.length, 1);

    const job = claimed[0];
    claimedJobId = job.jobId;
    assert.equal(job.osPrinterName, "HP LaserJet Pro M404dn");
    assert.equal(job.printConfig._pickupPinEnc, undefined);
    assert.ok(typeof job.downloadUrl === "string");

    // Verify the 2-min downloadUrl actually serves the verified PDF bytes
    const dlPath = new URL(job.downloadUrl).pathname + new URL(job.downloadUrl).search;
    const dlRes = await app.inject({ method: "GET", url: dlPath });
    assert.equal(dlRes.statusCode, 200);
    assert.ok(dlRes.rawPayload.subarray(0, 5).toString("ascii") === "%PDF-");
  });

  it("blocks cross-shop agent from updating another shop's print job (403)", async () => {
    const cross = await app.inject({
      method: "POST",
      url: `/agent/jobs/${claimedJobId}/status`,
      headers: { "x-agent-key": agentBKey },
      payload: { status: "PRINTED" },
    });
    assert.equal(cross.statusCode, 403);
  });

  it("progresses print job SPOOLING -> PRINTED and promotes order to READY (blocks re-finalizing)", async () => {
    const spool = await app.inject({
      method: "POST",
      url: `/agent/jobs/${claimedJobId}/status`,
      headers: { "x-agent-key": agentAKey },
      payload: { status: "SPOOLING" },
    });
    assert.equal(spool.statusCode, 200);

    const done = await app.inject({
      method: "POST",
      url: `/agent/jobs/${claimedJobId}/status`,
      headers: { "x-agent-key": agentAKey },
      payload: { status: "PRINTED" },
    });
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().orderStatus, "READY");

    const [orderRow] = await app.db.select().from(orders).where(eq(orders.id, claimedOrderId));
    assert.equal(orderRow.status, "READY");

    // Attempting to change an already PRINTED job must return 409
    const dup = await app.inject({
      method: "POST",
      url: `/agent/jobs/${claimedJobId}/status`,
      headers: { "x-agent-key": agentAKey },
      payload: { status: "ERROR", errorMessage: "Late error" },
    });
    assert.equal(dup.statusCode, 409);
  });

  it("recovers a DOWNLOADING print job abandoned > 3 minutes (shop PC power-cut resilience)", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `idem-pwr-${suffix}` },
      payload: {
        shopId: shopAId,
        printerId: printerAId,
        documentId: docId,
        printConfig: { colorMode: "BW", duplex: false, copies: 1, paperSize: "A4", pageRange: "1" },
      },
    });
    const { order, checkout } = create.json();
    const payId = `pay_pwr_${suffix}`;
    await app.inject({
      method: "POST",
      url: `/orders/${order.id}/verify-payment`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        razorpayOrderId: checkout.gatewayOrderId,
        razorpayPaymentId: payId,
        razorpaySignature: computeCheckoutSignature(checkout.gatewayOrderId, payId),
      },
    });

    // Claim once -> DOWNLOADING
    const firstPoll = await app.inject({
      method: "GET",
      url: "/agent/jobs/next",
      headers: { "x-agent-key": agentAKey },
    });
    const firstJobId = firstPoll.json().job.jobId;

    // Simulate power cut 5 minutes ago
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    await app.db.update(printJobs).set({ agentAckAt: fiveMinAgo }).where(eq(printJobs.id, firstJobId));

    // Next poll must auto-recover and re-claim the same job cleanly
    const secondPoll = await app.inject({
      method: "GET",
      url: "/agent/jobs/next",
      headers: { "x-agent-key": agentAKey },
    });
    assert.equal(secondPoll.statusCode, 200);
    assert.equal(secondPoll.json().job?.jobId, firstJobId);
  });

  it("immediately cuts off a revoked agent pairing with 401 Unauthorized", async () => {
    const rev = await app.inject({
      method: "DELETE",
      url: `/shops/${shopAId}/agent-pairings/${agentAPairingId}`,
      headers: { authorization: `Bearer ${shopOwnerAToken}` },
    });
    assert.equal(rev.statusCode, 200);

    const afterRevoke = await app.inject({
      method: "POST",
      url: "/agent/heartbeat",
      headers: { "x-agent-key": agentAKey },
      payload: { printers: [] },
    });
    assert.equal(afterRevoke.statusCode, 401);
  });
});
