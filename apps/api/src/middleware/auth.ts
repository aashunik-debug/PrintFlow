import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { users } from "@printflow/db";
import { verifyAccessToken, verifyGuestCookie, type AuthContext, type UserRole } from "../lib/crypto.ts";

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  let tokenCtx: AuthContext | null = null;

  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    tokenCtx = await verifyAccessToken(authHeader.slice(7));
  }

  if (!tokenCtx && req.cookies.pf_guest) {
    tokenCtx = await verifyGuestCookie(req.cookies.pf_guest);
  }

  if (!tokenCtx) {
    return reply.code(401).send({ error: "Authentication required" });
  }

  // Live PK lookup ensures suspended accounts and role changes take effect immediately
  const dbUser = await req.server.db.query.users.findFirst({
    where: eq(users.id, tokenCtx.userId),
    columns: { id: true, role: true, isGuest: true, isActive: true },
  });

  if (!dbUser || !dbUser.isActive) {
    return reply.code(401).send({ error: "Account suspended or inactive" });
  }

  req.auth = {
    userId: dbUser.id,
    role: dbUser.role,
    isGuest: dbUser.isGuest,
  };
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
