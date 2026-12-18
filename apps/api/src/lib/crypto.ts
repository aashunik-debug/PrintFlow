import crypto from "node:crypto";
import { promisify } from "node:util";
import { SignJWT, jwtVerify } from "jose";
import { env } from "../config/env.ts";

const scryptAsync = promisify(crypto.scrypt);
const accessKey = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const guestKey = new TextEncoder().encode(env.GUEST_COOKIE_SECRET);

export type UserRole = "CUSTOMER" | "SHOPKEEPER" | "SUPER_ADMIN";

export interface AuthContext {
  userId: string;
  role: UserRole;
  isGuest: boolean;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, "hex");
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export async function signAccessToken(payload: AuthContext): Promise<string> {
  return new SignJWT({ role: payload.role, isGuest: payload.isGuest })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.userId)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(accessKey);
}

export async function verifyAccessToken(token: string): Promise<AuthContext | null> {
  try {
    const { payload } = await jwtVerify(token, accessKey, { algorithms: ["HS256"] });
    if (!payload.sub || typeof payload.role !== "string") return null;
    return {
      userId: payload.sub,
      role: payload.role as UserRole,
      isGuest: Boolean(payload.isGuest),
    };
  } catch {
    return null;
  }
}

export async function signGuestCookie(userId: string): Promise<string> {
  return new SignJWT({ role: "CUSTOMER", isGuest: true })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(guestKey);
}

export async function verifyGuestCookie(token: string): Promise<AuthContext | null> {
  try {
    const { payload } = await jwtVerify(token, guestKey, { algorithms: ["HS256"] });
    if (!payload.sub || payload.isGuest !== true) return null;
    return { userId: payload.sub, role: "CUSTOMER", isGuest: true };
  } catch {
    return null;
  }
}
