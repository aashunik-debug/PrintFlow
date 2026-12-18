import type { FastifyReply, FastifyRequest } from "fastify";
import { verifyAccessToken, verifyGuestCookie, type AuthContext, type UserRole } from "../lib/crypto.ts";

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const ctx = await verifyAccessToken(authHeader.slice(7));
    if (ctx) {
      req.auth = ctx;
      return;
    }
  }

  const guestCookie = req.cookies.pf_guest;
  if (guestCookie) {
    const ctx = await verifyGuestCookie(guestCookie);
    if (ctx) {
      req.auth = ctx;
      return;
    }
  }

  return reply.code(401).send({ error: "Authentication required" });
}

export function requireRole(...allowedRoles: UserRole[]) {
  return async function roleGuard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    if (!allowedRoles.includes(req.auth.role)) {
      return reply.code(403).send({ error: "Forbidden: insufficient role" });
    }
  };
}

export async function requireRegisteredUser(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.auth) {
    return reply.code(401).send({ error: "Authentication required" });
  }
  if (req.auth.isGuest) {
    return reply.code(403).send({ error: "Registered account required" });
  }
}
