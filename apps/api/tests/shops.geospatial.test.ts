import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { auditLogs, shops, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { signAccessToken } from "../src/lib/crypto.ts";

describe("Step 4 Hardened Shops, PostGIS Nearby Discovery, Printers & IDOR Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();
  const owner1Email = `owner1_${suffix}@printflow.test`;
  const owner2Email = `owner2_${suffix}@printflow.test`;
  const adminEmail = `admin_${suffix}@printflow.test`;

  let owner1Token = "";
  let owner2Token = "";
  let adminToken = "";
  let adminId = "";

  let puneShopId = "";
  let puneQrSlug = "";
  let mumbaiShopId = "";
  let printerId = "";

  before(async () => {
    app = await buildApp();

    const r1 = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Owner One", email: owner1Email, password: "Password123!", role: "SHOPKEEPER" },
    });
    owner1Token = r1.json().accessToken;

    const r2 = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Owner Two", email: owner2Email, password: "Password123!", role: "SHOPKEEPER" },
    });
    owner2Token = r2.json().accessToken;

    const [admin] = await app.db
      .insert(users)
      .values({ name: "Super Admin", email: adminEmail, role: "SUPER_ADMIN", isGuest: false })
      .returning({ id: users.id });
    adminId = admin.id;
    adminToken = await signAccessToken({ userId: admin.id, role: "SUPER_ADMIN", isGuest: false });
  });

  after(async () => {
    if (puneShopId) await app.db.delete(shops).where(eq(shops.id, puneShopId));
    if (mumbaiShopId) await app.db.delete(shops).where(eq(shops.id, mumbaiShopId));
    await app.db.delete(auditLogs).where(eq(auditLogs.actorId, adminId));
    await app.db.delete(users).where(eq(users.email, owner1Email));
    await app.db.delete(users).where(eq(users.email, owner2Email));
    await app.db.delete(users).where(eq(users.email, adminEmail));
    await app.close();
  });

  it("registers a shop as unapproved and keeps it hidden from public nearby search & QR", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: {
        name: "Sai Print Point",
        address: "FC Road, Shivajinagar",
        city: "Pune",
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });
    assert.equal(res.statusCode, 201);
    const shop = res.json().shop;
    assert.equal(shop.isApproved, false);
    assert.equal(shop.isAcceptingOrders, false);
    assert.ok(shop.qrSlug.startsWith("sai-print-point-"));
    puneShopId = shop.id;
    puneQrSlug = shop.qrSlug;

    const resumeAttempt = await app.inject({
      method: "PATCH",
      url: `/shops/${puneShopId}/status`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: { isAcceptingOrders: true },
    });
    assert.equal(resumeAttempt.statusCode, 403);

    const qrRes = await app.inject({ method: "GET", url: `/s/${puneQrSlug}` });
    assert.equal(qrRes.statusCode, 404);
  });

  it("blocks non-admins from approving shops", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${puneShopId}/approval`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: { isApproved: true },
    });
    assert.equal(res.statusCode, 403);
  });

  it("allows SUPER_ADMIN to approve shop, records audit log, and runs GIST-indexed PostGIS ST_DWithin", async () => {
    const mRes = await app.inject({
      method: "POST",
      url: "/shops",
      headers: { authorization: `Bearer ${owner2Token}` },
      payload: {
        name: "Marine Xerox",
        address: "Churchgate",
        city: "Mumbai",
        latitude: 18.9388,
        longitude: 72.8354,
      },
    });
    mumbaiShopId = mRes.json().shop.id;

    const appPune = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${puneShopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true, commissionBps: 400 },
    });
    assert.equal(appPune.statusCode, 200);
    assert.equal(appPune.json().shop.isApproved, true);

    await app.inject({
      method: "PATCH",
      url: `/admin/shops/${mumbaiShopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: true },
    });

    const nearby = await app.inject({
      method: "GET",
      url: "/shops/nearby?lat=18.5230&lng=73.8567&radiusKm=5",
    });
    assert.equal(nearby.statusCode, 200);
    const list = nearby.json().shops as Array<{
      id: string;
      distanceMeters: number;
      totalPrinterCount: number;
      onlinePrinterCount: number;
    }>;
    const foundPune = list.find((s) => s.id === puneShopId);
    const foundMumbai = list.find((s) => s.id === mumbaiShopId);

    assert.ok(foundPune, "Pune shop should be found within 5km");
    assert.ok(foundPune.distanceMeters > 100 && foundPune.distanceMeters < 600);
    assert.equal(foundPune.totalPrinterCount, 0);
    assert.equal(foundPune.onlinePrinterCount, 0);
    assert.equal(foundMumbai, undefined, "Mumbai shop (~120km away) must be excluded");

    const logs = await app.db.query.auditLogs.findMany({
      where: eq(auditLogs.targetId, puneShopId),
    });
    assert.ok(logs.some((l) => l.action === "SHOP_APPROVED"));
  });

  it("rejects creating a color/duplex printer when required prices are missing", async () => {
    const badColor = await app.inject({
      method: "POST",
      url: `/shops/${puneShopId}/printers`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: {
        osPrinterName: "Canon Color",
        displayName: "Broken Color Printer",
        capabilitiesJson: { paperSizes: ["A4"], supportsColor: true, supportsDuplex: false, ppm: 20 },
        pricingJson: { bwSinglePaise: 200 },
      },
    });
    assert.equal(badColor.statusCode, 400);
  });

  it("allows owner to add printer, blocks manual ONLINE status, and blocks cross-shop IDOR", async () => {
    const addRes = await app.inject({
      method: "POST",
      url: `/shops/${puneShopId}/printers`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: {
        osPrinterName: "HP LaserJet Pro M404dn",
        displayName: "HP Laser B&W #1",
        capabilitiesJson: { paperSizes: ["A4", "A3"], supportsColor: false, supportsDuplex: true, ppm: 38 },
        pricingJson: { bwSinglePaise: 200, bwDuplexPaise: 300 },
        paperStockRemaining: 500,
      },
    });
    assert.equal(addRes.statusCode, 201);
    printerId = addRes.json().printer.id;

    // Shopkeeper MUST NOT be able to fake ONLINE without an active Print Agent
    const fakeOnline = await app.inject({
      method: "PATCH",
      url: `/shops/${puneShopId}/printers/${printerId}`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: { status: "ONLINE" },
    });
    assert.equal(fakeOnline.statusCode, 400);

    // Partial PATCH enabling color without setting colorSinglePaise must fail
    const badPatch = await app.inject({
      method: "PATCH",
      url: `/shops/${puneShopId}/printers/${printerId}`,
      headers: { authorization: `Bearer ${owner1Token}` },
      payload: { capabilitiesJson: { paperSizes: ["A4"], supportsColor: true, supportsDuplex: true, ppm: 38 } },
    });
    assert.equal(badPatch.statusCode, 400);

    // Cross-shop IDOR attack by owner2 must fail with 403
    const idorPrinter = await app.inject({
      method: "PATCH",
      url: `/shops/${puneShopId}/printers/${printerId}`,
      headers: { authorization: `Bearer ${owner2Token}` },
      payload: { status: "DISABLED" },
    });
    assert.equal(idorPrinter.statusCode, 403);
  });

  it("includes accurate printer counts in /shops/nearby and rejects malformed QR slugs", async () => {
    const nearby = await app.inject({
      method: "GET",
      url: "/shops/nearby?lat=18.5230&lng=73.8567&radiusKm=5",
    });
    const list = nearby.json().shops as Array<{ id: string; totalPrinterCount: number; onlinePrinterCount: number }>;
    const foundPune = list.find((s) => s.id === puneShopId);
    assert.ok(foundPune);
    assert.equal(foundPune.totalPrinterCount, 1);
    assert.equal(foundPune.onlinePrinterCount, 0);

    const badQr = await app.inject({ method: "GET", url: "/s/BAD!!SLUG" });
    assert.equal(badQr.statusCode, 400);
  });

  it("resolves public /s/:qrSlug with printers and optional pre-selected printerId", async () => {
    const qr = await app.inject({
      method: "GET",
      url: `/s/${puneQrSlug}?printerId=${printerId}`,
    });
    assert.equal(qr.statusCode, 200);
    const body = qr.json();
    assert.equal(body.shop.id, puneShopId);
    assert.equal(body.printers.length, 1);
    assert.equal(body.selectedPrinterId, printerId);
  });

  it("suspending a shop immediately pauses orders and hides it from QR resolution", async () => {
    const suspend = await app.inject({
      method: "PATCH",
      url: `/admin/shops/${puneShopId}/approval`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { isApproved: false },
    });
    assert.equal(suspend.statusCode, 200);
    assert.equal(suspend.json().shop.isAcceptingOrders, false);

    const qrAfter = await app.inject({ method: "GET", url: `/s/${puneQrSlug}` });
    assert.equal(qrAfter.statusCode, 404);
  });
});
