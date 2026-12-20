import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { sql } from "drizzle-orm";
import Fastify from "fastify";
import { createDb } from "@printflow/db";
import { env } from "./config/env.ts";
import { reconcileStaleOrders } from "./lib/orderState.ts";
import { stopQueue } from "./lib/queue.ts";
import { realtimeBus } from "./lib/realtime.ts";
import { adminControlRoutes } from "./routes/adminControl.ts";
import { agentRoutes } from "./routes/agent.ts";
import { authRoutes } from "./routes/auth.ts";
import { dashboardRoutes } from "./routes/dashboards.ts";
import { documentRoutes } from "./routes/documents.ts";
import { eventRoutes } from "./routes/events.ts";
import { orderRoutes } from "./routes/orders.ts";
import { customerLoopRoutes } from "./routes/customerLoop.ts";
import { printEngineRoutes } from "./routes/printEngine.ts";
import { shopOpsRoutes } from "./routes/shopOps.ts";
import { shopRoutes } from "./routes/shops.ts";

declare module "fastify" {
  interface FastifyInstance {
    db: ReturnType<typeof createDb>["db"];
  }
}

export async function buildApp() {
  const app = Fastify({ logger: env.NODE_ENV === "development" });
  const { db, pool } = createDb(env.DATABASE_URL);
  app.decorate("db", db);

  await app.register(helmet);
  await app.register(cors, { origin: env.APP_URL, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: env.NODE_ENV === "test" ? 1000 : 120,
    timeWindow: "1 minute",
  });

  app.get("/health", async () => {
    await app.db.execute(sql`SELECT 1`);
    return { status: "ok", db: "connected" };
  });

  await app.register(authRoutes);
  await app.register(shopRoutes);
  await app.register(documentRoutes);
  await app.register(orderRoutes);
  await app.register(agentRoutes);
  await app.register(dashboardRoutes);
  await app.register(eventRoutes);
  await app.register(printEngineRoutes);
  await app.register(customerLoopRoutes);
  await app.register(shopOpsRoutes);
  await app.register(adminControlRoutes);

  let reconcileTimer: NodeJS.Timeout | null = null;
  if (env.NODE_ENV !== "test") {
    reconcileTimer = setInterval(() => {
      reconcileStaleOrders(app.db, { minAgeSeconds: 60 }).catch((err) => {
        app.log.error(err, "Payment reconciliation tick failed");
      });
    }, 60_000);
    reconcileTimer.unref();
  }

  app.addHook("onClose", async () => {
    if (reconcileTimer) clearInterval(reconcileTimer);
    realtimeBus.closeAllStreams();
    await stopQueue();
    await pool.end();
  });

  return app;
}
