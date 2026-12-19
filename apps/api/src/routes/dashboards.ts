import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  agentPairings,
  auditLogs,
  documents,
  ledgerEntries,
  orders,
  printers,
  shops,
} from "@printflow/db";
import { decryptPickupPin } from "../lib/orderState.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

export async function dashboardRoutes(app: FastifyInstance) {
  // GET /dashboard/customer — Caller's recent orders (with private pickupPin) & active non-expired documents
  app.get("/dashboard/customer", { preHandler: [requireAuth] }, async (req, reply) => {
    const userId = req.auth!.userId;
    const now = new Date();

    const myOrders = await app.db
      .select()
      .from(orders)
      .where(eq(orders.customerId, userId))
      .orderBy(desc(orders.createdAt))
      .limit(30);

    const myDocs = await app.db
      .select({
        id: documents.id,
        originalFilename: documents.originalFilename,
        mimeType: documents.mimeType,
        fileSizeBytes: documents.fileSizeBytes,
        pageCount: documents.pageCount,
        conversionStatus: documents.conversionStatus,
        expiresAt: documents.expiresAt,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.userId, userId),
          isNull(documents.deletedAt),
          gt(documents.expiresAt, now),
        ),
      )
      .orderBy(desc(documents.createdAt))
      .limit(20);

    const sanitizedOrders = myOrders.map((o) => {
      const cfg = (o.printConfigJson ?? {}) as Record<string, unknown>;
      const { _pickupPinEnc, _idempotencyPayloadHash, ...cleanCfg } = cfg;
      return {
        id: o.id,
        orderCode: o.orderCode,
        shopId: o.shopId,
        printerId: o.printerId,
        dailyTokenNo: o.dailyTokenNo,
        status: o.status,
        totalPaise: o.totalPaise,
        printConfig: cleanCfg,
        pickupPin: decryptPickupPin(_pickupPinEnc),
        paidAt: o.paidAt,
        collectedAt: o.collectedAt,
        createdAt: o.createdAt,
      };
    });

    return reply.send({ orders: sanitizedOrders, documents: myDocs });
  });

  // GET /dashboard/shopkeeper — Owned shops, printers, order queue (NO pickupPin), pairings & balances
  app.get(
    "/dashboard/shopkeeper",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const myShops = await app.db
        .select()
        .from(shops)
        .where(eq(shops.ownerId, req.auth!.userId))
        .orderBy(desc(shops.createdAt));

      const shopIds = myShops.map((s) => s.id);
      if (shopIds.length === 0) {
        return reply.send({ shops: [], printers: [], orders: [], pairings: [], balances: {} });
      }

      const [shopPrinters, shopOrders, shopPairings, balanceRows] = await Promise.all([
        app.db.select().from(printers).where(inArray(printers.shopId, shopIds)),
        app.db
          .select()
          .from(orders)
          .where(inArray(orders.shopId, shopIds))
          .orderBy(desc(orders.createdAt))
          .limit(50),
        app.db
          .select({
            id: agentPairings.id,
            shopId: agentPairings.shopId,
            machineName: agentPairings.machineName,
            isRevoked: agentPairings.isRevoked,
            lastSeenAt: agentPairings.lastSeenAt,
            expiresAt: agentPairings.expiresAt,
            createdAt: agentPairings.createdAt,
          })
          .from(agentPairings)
          .where(inArray(agentPairings.shopId, shopIds))
          .orderBy(desc(agentPairings.createdAt)),
        app.db
          .select({
            shopId: ledgerEntries.shopId,
            netBalancePaise: sql<number>`COALESCE(SUM(${ledgerEntries.amountPaise}), 0)::int`,
          })
          .from(ledgerEntries)
          .where(inArray(ledgerEntries.shopId, shopIds))
          .groupBy(ledgerEntries.shopId),
      ]);

      const balances: Record<string, number> = {};
      for (const b of balanceRows) balances[b.shopId] = b.netBalancePaise;

      const safeOrders = shopOrders.map((o) => {
        const cfg = (o.printConfigJson ?? {}) as Record<string, unknown>;
        const { _pickupPinEnc, _idempotencyPayloadHash, ...cleanCfg } = cfg;
        return {
          id: o.id,
          orderCode: o.orderCode,
          shopId: o.shopId,
          printerId: o.printerId,
          dailyTokenNo: o.dailyTokenNo,
          status: o.status,
          totalPaise: o.totalPaise,
          printConfig: cleanCfg,
          paidAt: o.paidAt,
          collectedAt: o.collectedAt,
          createdAt: o.createdAt,
        };
      });

      return reply.send({
        shops: myShops,
        printers: shopPrinters,
        orders: safeOrders,
        pairings: shopPairings,
        balances,
      });
    },
  );

  // GET /dashboard/admin — Super Admin KPIs, all shops, and immutable security audit logs
  app.get(
    "/dashboard/admin",
    { preHandler: [requireAuth, requireRole("SUPER_ADMIN")] },
    async (_req, reply) => {
      const [allShops, recentLogs, kpiRows] = await Promise.all([
        app.db.select().from(shops).orderBy(desc(shops.createdAt)).limit(100),
        app.db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(50),
        app.db
          .select({
            totalOrders: sql<number>`COUNT(*)::int`,
            grossRevenuePaise: sql<number>`COALESCE(SUM(CASE WHEN ${orders.status} IN ('PAID','QUEUED','PRINTING','READY','COLLECTED') THEN ${orders.totalPaise} ELSE 0 END), 0)::int`,
          })
          .from(orders),
      ]);

      const pendingShops = allShops.filter((s) => !s.isApproved).length;
      const activeShops = allShops.filter((s) => s.isApproved && s.isAcceptingOrders).length;

      return reply.send({
        kpis: {
          totalShops: allShops.length,
          pendingShops,
          activeShops,
          totalOrders: kpiRows[0]?.totalOrders ?? 0,
          grossRevenuePaise: kpiRows[0]?.grossRevenuePaise ?? 0,
        },
        shops: allShops,
        auditLogs: recentLogs,
      });
    },
  );
}
