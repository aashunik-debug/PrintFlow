import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { documents, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";

describe("Step 8 Interconnected Dashboards RBAC & Data Isolation Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();
  let custToken = "";
  let shopToken = "";
  let adminToken = "";

  async function reg(email: string, name: string, role?: "SHOPKEEPER" | "SUPER_ADMIN") {
    const r = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name, email, password: "StrongPassword123!" },
    });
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
    custToken = await reg(`d8_cust_${suffix}@printflow.test`, "Dash Cust");
    shopToken = await reg(`d8_shop_${suffix}@printflow.test`, "Dash Shop", "SHOPKEEPER");
    adminToken = await reg(`d8_admin_${suffix}@printflow.test`, "Dash Admin", "SUPER_ADMIN");
  });

  after(async () => {
    await app.close();
  });

  it("allows customer to load /dashboard/customer and blocks customer from shopkeeper/admin dashboards", async () => {
    const ok = await app.inject({
      method: "GET",
      url: "/dashboard/customer",
      headers: { authorization: `Bearer ${custToken}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.ok(Array.isArray(ok.json().orders));

    const blockedShop = await app.inject({
      method: "GET",
      url: "/dashboard/shopkeeper",
      headers: { authorization: `Bearer ${custToken}` },
    });
    assert.equal(blockedShop.statusCode, 403);

    const blockedAdmin = await app.inject({
      method: "GET",
      url: "/dashboard/admin",
      headers: { authorization: `Bearer ${custToken}` },
    });
    assert.equal(blockedAdmin.statusCode, 403);
  });

  it("allows shopkeeper to load /dashboard/shopkeeper and blocks them from /dashboard/admin", async () => {
    const ok = await app.inject({
      method: "GET",
      url: "/dashboard/shopkeeper",
      headers: { authorization: `Bearer ${shopToken}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.ok(Array.isArray(ok.json().shops));

    const blocked = await app.inject({
      method: "GET",
      url: "/dashboard/admin",
      headers: { authorization: `Bearer ${shopToken}` },
    });
    assert.equal(blocked.statusCode, 403);
  });

  it("allows SUPER_ADMIN to load platform KPIs, shops, and immutable audit logs", async () => {
    const ok = await app.inject({
      method: "GET",
      url: "/dashboard/admin",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(ok.statusCode, 200);
    const body = ok.json();
    assert.equal(typeof body.kpis.totalShops, "number");
    assert.ok(Array.isArray(body.auditLogs));
  });

  it("hides soft-deleted and expired documents from /dashboard/customer", async () => {
    const [cust] = await app.db
      .select()
      .from(users)
      .where(eq(users.email, `d8_cust_${suffix}@printflow.test`));

    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 3600_000);

    await app.db.insert(documents).values([
      {
        userId: cust.id,
        originalS3Key: `orig/deleted_${suffix}.pdf`,
        originalFilename: "deleted.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 100,
        expiresAt: future,
        deletedAt: new Date(),
      },
      {
        userId: cust.id,
        originalS3Key: `orig/expired_${suffix}.pdf`,
        originalFilename: "expired.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 100,
        expiresAt: past,
      },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/dashboard/customer",
      headers: { authorization: `Bearer ${custToken}` },
    });
    assert.equal(res.statusCode, 200);
    const names = (res.json().documents as Array<{ originalFilename: string }>).map(
      (d) => d.originalFilename,
    );
    assert.ok(!names.includes("deleted.pdf"));
    assert.ok(!names.includes("expired.pdf"));
  });
});
