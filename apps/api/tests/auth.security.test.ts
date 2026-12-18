import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { authTokens, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { generateOpaqueToken, sha256 } from "../src/lib/crypto.ts";

describe("Step 3 Hardened Auth, Guest Sessions & RBAC Security Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const testEmail = `student_${Date.now()}@printflow.test`;
  const shopEmail = `shop_${Date.now()}@printflow.test`;
  let customerToken = "";
  let customerId = "";
  let refreshCookieHeader = "";

  before(async () => {
    app = await buildApp();
  });

  after(async () => {
    await app.db.delete(users).where(eq(users.email, testEmail));
    await app.db.delete(users).where(eq(users.email, shopEmail));
    await app.close();
  });

  it("GET /health confirms live PostgreSQL connection", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: "ok", db: "connected" });
  });

  it("blocks self-registration as SUPER_ADMIN", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: "Attacker",
        email: `evil_${Date.now()}@printflow.test`,
        password: "Password123!",
        role: "SUPER_ADMIN",
      },
    });
    assert.equal(res.statusCode, 400);
  });

  it("registers customer, returns accessToken + HttpOnly refresh cookie, and never exposes passwordHash", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Test Student", email: testEmail, password: "Password123!" },
    });
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.ok(body.accessToken);
    assert.equal(body.user.passwordHash, undefined);
    customerToken = body.accessToken;
    customerId = body.user.id;

    const setCookie = res.headers["set-cookie"];
    const cookieStr = Array.isArray(setCookie) ? setCookie.join("; ") : String(setCookie ?? "");
    assert.ok(cookieStr.includes("pf_refresh="));
    assert.ok(cookieStr.includes("HttpOnly"));
    refreshCookieHeader = cookieStr.split(";")[0];

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.email, testEmail);
    assert.equal(me.json().user.passwordHash, undefined);
  });

  it("returns 409 Conflict cleanly on duplicate registration (never 500)", async () => {
    const dup = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Duplicate Student", email: testEmail, password: "Password123!" },
    });
    assert.equal(dup.statusCode, 409);
  });

  it("creates signed HttpOnly guest session and blocks guest from admin routes", async () => {
    const guestRes = await app.inject({ method: "POST", url: "/auth/guest" });
    assert.equal(guestRes.statusCode, 201);
    const guestId = guestRes.json().user.id;

    const rawCookie = String(guestRes.headers["set-cookie"] ?? "").split(";")[0];
    assert.ok(rawCookie.includes("pf_guest="));

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: rawCookie },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.isGuest, true);

    const adminAttempt = await app.inject({
      method: "GET",
      url: "/admin/ping",
      headers: { cookie: rawCookie },
    });
    assert.equal(adminAttempt.statusCode, 403);

    await app.db.delete(users).where(eq(users.id, guestId));
  });

  it("enforces strict RBAC between CUSTOMER, SHOPKEEPER, and SUPER_ADMIN", async () => {
    const custOnAdmin = await app.inject({
      method: "GET",
      url: "/admin/ping",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(custOnAdmin.statusCode, 403);

    const custOnShop = await app.inject({
      method: "GET",
      url: "/shopkeeper/ping",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(custOnShop.statusCode, 403);

    const shopReg = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        name: "Shop Owner",
        email: shopEmail,
        password: "Password123!",
        role: "SHOPKEEPER",
      },
    });
    const shopToken = shopReg.json().accessToken;

    const shopOnShop = await app.inject({
      method: "GET",
      url: "/shopkeeper/ping",
      headers: { authorization: `Bearer ${shopToken}` },
    });
    assert.equal(shopOnShop.statusCode, 200);

    const shopOnAdmin = await app.inject({
      method: "GET",
      url: "/admin/ping",
      headers: { authorization: `Bearer ${shopToken}` },
    });
    assert.equal(shopOnAdmin.statusCode, 403);
  });

  it("rotates refresh token and revokes entire session family on replay theft", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { cookie: refreshCookieHeader },
    });
    assert.equal(first.statusCode, 200);
    const secondCookie = String(first.headers["set-cookie"] ?? "").split(";")[0];
    assert.ok(secondCookie.includes("pf_refresh="));

    // Attacker replays the OLD cookie -> 401 + revokes the NEW cookie too!
    const replay = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { cookie: refreshCookieHeader },
    });
    assert.equal(replay.statusCode, 401);

    // The newly rotated cookie must now ALSO be revoked!
    const afterTheft = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { cookie: secondCookie },
    });
    assert.equal(afterTheft.statusCode, 401);
  });

  it("Bug 04 defense: password reset is strictly single-use, ignores forged userId, and invalidates old password", async () => {
    const rawReset = generateOpaqueToken(32);
    await app.db.insert(authTokens).values({
      userId: customerId,
      tokenHash: sha256(rawReset),
      purpose: "PASSWORD_RESET",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    const reset1 = await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: {
        userId: "00000000-0000-0000-0000-000000000000",
        token: rawReset,
        newPassword: "NewStrongPassword99!",
      },
    });
    assert.equal(reset1.statusCode, 200);

    const reset2 = await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: rawReset, newPassword: "AnotherPassword99!" },
    });
    assert.equal(reset2.statusCode, 400);

    const oldLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: testEmail, password: "Password123!" },
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: testEmail, password: "NewStrongPassword99!" },
    });
    assert.equal(newLogin.statusCode, 200);
  });

  it("immediately blocks a suspended user even with a valid unexpired JWT", async () => {
    await app.db.update(users).set({ isActive: false }).where(eq(users.id, customerId));

    const blocked = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    assert.equal(blocked.statusCode, 401);

    // Restore for cleanup clarity
    await app.db.update(users).set({ isActive: true }).where(eq(users.id, customerId));
  });

  it("runs cleanly under NODE_ENV=test preload", () => {
    assert.equal(process.env.NODE_ENV, "test");
  });
});
