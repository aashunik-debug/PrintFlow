import crypto from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { auditLogs, printers, shops } from "@printflow/db";
import { requireAuth, requireRegisteredUser, requireRole } from "../middleware/auth.ts";

const createShopSchema = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().min(5).max(300),
  city: z.string().trim().min(2).max(80),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timingsJson: z.record(z.string(), z.unknown()).optional().default({}),
});

const shopStatusSchema = z.object({
  isAcceptingOrders: z.boolean(),
});

const adminApprovalSchema = z.object({
  isApproved: z.boolean(),
  commissionBps: z.number().int().min(0).max(5000).optional(),
});

const capabilitiesSchema = z.object({
  paperSizes: z.array(z.enum(["A4", "A3", "A2", "A1"])).min(1),
  supportsColor: z.boolean(),
  supportsDuplex: z.boolean(),
  ppm: z.number().int().min(1).max(200).default(20),
});

const pricingSchema = z.object({
  bwSinglePaise: z.number().int().positive().max(100000),
  bwDuplexPaise: z.number().int().positive().max(100000).optional(),
  colorSinglePaise: z.number().int().positive().max(200000).optional(),
  colorDuplexPaise: z.number().int().positive().max(200000).optional(),
});

type Capabilities = z.infer<typeof capabilitiesSchema>;
type Pricing = z.infer<typeof pricingSchema>;

function validateCapabilitiesPricing(caps: Capabilities, pricing: Pricing): string | null {
  if (caps.supportsColor && !pricing.colorSinglePaise) {
    return "colorSinglePaise is required when supportsColor is true";
  }
  if (caps.supportsDuplex && !pricing.bwDuplexPaise) {
    return "bwDuplexPaise is required when supportsDuplex is true";
  }
  if (caps.supportsColor && caps.supportsDuplex && !pricing.colorDuplexPaise) {
    return "colorDuplexPaise is required when both supportsColor and supportsDuplex are true";
  }
  return null;
}

const createPrinterSchema = z.object({
  osPrinterName: z.string().trim().min(1).max(160),
  displayName: z.string().trim().min(2).max(120),
  capabilitiesJson: capabilitiesSchema,
  pricingJson: pricingSchema,
  paperStockRemaining: z.number().int().min(0).max(100000).nullable().optional(),
});

// Shopkeepers may only DISABLE or set OFFLINE; only the Print Agent heartbeat can promote to ONLINE
const updatePrinterSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  capabilitiesJson: capabilitiesSchema.optional(),
  pricingJson: pricingSchema.optional(),
  paperStockRemaining: z.number().int().min(0).max(100000).nullable().optional(),
  status: z.enum(["DISABLED", "OFFLINE"]).optional(),
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radiusKm: z.coerce.number().min(0.1).max(50).default(5),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const uuidSchema = z.string().uuid();
const qrSlugSchema = z.string().regex(/^[a-z0-9-]{3,64}$/);

function makeQrSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || "shop"}-${suffix}`;
}

export async function shopRoutes(app: FastifyInstance): Promise<void> {
  // ── SHOPKEEPER: Register a new print shop ──
  app.post(
    "/shops",
    { preHandler: [requireAuth, requireRegisteredUser, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const parsed = createShopSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid shop data", details: parsed.error.flatten() });
      }
      const { name, address, city, latitude, longitude, timingsJson } = parsed.data;
      const qrSlug = makeQrSlug(name);

      const [shop] = await app.db
        .insert(shops)
        .values({
          ownerId: req.auth!.userId,
          name,
          qrSlug,
          address,
          city,
          location: { x: longitude, y: latitude },
          timingsJson,
          isApproved: false,
          isAcceptingOrders: false,
        })
        .returning();

      return reply.code(201).send({ shop });
    },
  );

  // ── SHOPKEEPER: List own shops ──
  app.get(
    "/shops/mine",
    { preHandler: [requireAuth, requireRegisteredUser, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const myShops = await app.db.query.shops.findMany({
        where: eq(shops.ownerId, req.auth!.userId),
      });
      return reply.send({ shops: myShops });
    },
  );

  // ── SHOPKEEPER: Pause or resume order acceptance ──
  app.patch(
    "/shops/:shopId/status",
    { preHandler: [requireAuth, requireRegisteredUser, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params as { shopId: string };
      if (!uuidSchema.safeParse(shopId).success) {
        return reply.code(400).send({ error: "Invalid shopId" });
      }
      const parsed = shopStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid status payload" });
      }

      const shop = await app.db.query.shops.findFirst({ where: eq(shops.id, shopId) });
      if (!shop) return reply.code(404).send({ error: "Shop not found" });

      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }
      if (parsed.data.isAcceptingOrders && !shop.isApproved) {
        return reply.code(403).send({ error: "Shop must be approved by PrintFlow Admin before accepting orders" });
      }

      const [updated] = await app.db
        .update(shops)
        .set({ isAcceptingOrders: parsed.data.isAcceptingOrders, updatedAt: new Date() })
        .where(eq(shops.id, shopId))
        .returning();

      return reply.send({ shop: updated });
    },
  );

  // ── SHOPKEEPER: Add a printer (enforces cross-field capabilities <-> pricing consistency) ──
  app.post(
    "/shops/:shopId/printers",
    { preHandler: [requireAuth, requireRegisteredUser, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params as { shopId: string };
      if (!uuidSchema.safeParse(shopId).success) {
        return reply.code(400).send({ error: "Invalid shopId" });
      }
      const parsed = createPrinterSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid printer configuration", details: parsed.error.flatten() });
      }

      const mismatch = validateCapabilitiesPricing(parsed.data.capabilitiesJson, parsed.data.pricingJson);
      if (mismatch) {
        return reply.code(400).send({ error: mismatch });
      }

      const shop = await app.db.query.shops.findFirst({ where: eq(shops.id, shopId) });
      if (!shop) return reply.code(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }

      const [printer] = await app.db
        .insert(printers)
        .values({
          shopId,
          osPrinterName: parsed.data.osPrinterName,
          displayName: parsed.data.displayName,
          capabilitiesJson: parsed.data.capabilitiesJson,
          pricingJson: parsed.data.pricingJson,
          paperStockRemaining: parsed.data.paperStockRemaining ?? null,
          status: "OFFLINE",
        })
        .returning();

      return reply.code(201).send({ printer });
    },
  );

  // ── SHOPKEEPER: Update printer (blocks manual ONLINE, validates merged capabilities + pricing) ──
  app.patch(
    "/shops/:shopId/printers/:printerId",
    { preHandler: [requireAuth, requireRegisteredUser, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId, printerId } = req.params as { shopId: string; printerId: string };
      if (!uuidSchema.safeParse(shopId).success || !uuidSchema.safeParse(printerId).success) {
        return reply.code(400).send({ error: "Invalid shopId or printerId" });
      }
      const parsed = updatePrinterSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid printer update", details: parsed.error.flatten() });
      }

      const shop = await app.db.query.shops.findFirst({ where: eq(shops.id, shopId) });
      if (!shop) return reply.code(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }

      const existing = await app.db.query.printers.findFirst({
        where: and(eq(printers.id, printerId), eq(printers.shopId, shopId)),
      });
      if (!existing) return reply.code(404).send({ error: "Printer not found in this shop" });

      const mergedCaps = (parsed.data.capabilitiesJson ?? existing.capabilitiesJson) as Capabilities;
      const mergedPricing = (parsed.data.pricingJson ?? existing.pricingJson) as Pricing;
      const mismatch = validateCapabilitiesPricing(mergedCaps, mergedPricing);
      if (mismatch) {
        return reply.code(400).send({ error: mismatch });
      }

      const [updated] = await app.db
        .update(printers)
        .set({ ...parsed.data, updatedAt: new Date() })
        .where(and(eq(printers.id, printerId), eq(printers.shopId, shopId)))
        .returning();

      return reply.send({ printer: updated });
    },
  );

  // ── SUPER ADMIN: Approve or suspend a shop (with immutable audit log) ──
  app.patch(
    "/admin/shops/:shopId/approval",
    { preHandler: [requireAuth, requireRole("SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params as { shopId: string };
      if (!uuidSchema.safeParse(shopId).success) {
        return reply.code(400).send({ error: "Invalid shopId" });
      }
      const parsed = adminApprovalSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid approval payload" });
      }

      const updated = await app.db.transaction(async (tx) => {
        const updateData: {
          isApproved: boolean;
          isAcceptingOrders?: boolean;
          commissionBps?: number;
          updatedAt: Date;
        } = {
          isApproved: parsed.data.isApproved,
          updatedAt: new Date(),
        };

        if (!parsed.data.isApproved) {
          updateData.isAcceptingOrders = false;
        }
        if (parsed.data.commissionBps !== undefined) {
          updateData.commissionBps = parsed.data.commissionBps;
        }

        const [row] = await tx
          .update(shops)
          .set(updateData)
          .where(eq(shops.id, shopId))
          .returning();

        if (!row) return null;

        await tx.insert(auditLogs).values({
          actorId: req.auth!.userId,
          actorRole: req.auth!.role,
          action: parsed.data.isApproved ? "SHOP_APPROVED" : "SHOP_SUSPENDED",
          targetType: "SHOP",
          targetId: shopId,
          metadataJson: {
            isApproved: parsed.data.isApproved,
            commissionBps: row.commissionBps,
          },
          ipAddress: req.ip,
        });

        return row;
      });

      if (!updated) return reply.code(404).send({ error: "Shop not found" });
      return reply.send({ shop: updated });
    },
  );

  // ── PUBLIC / CUSTOMER: PostGIS GIST-indexed nearby approved shops + printer counts ──
  app.get("/shops/nearby", async (req, reply) => {
    const parsed = nearbyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid coordinates or radius", details: parsed.error.flatten() });
    }
    const { lat, lng, radiusKm, limit } = parsed.data;
    const radiusMeters = Math.round(radiusKm * 1000);

    // Bounding-box pre-filter lets Postgres use idx_shops_location_gist before exact geodesic ST_DWithin
    const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    const latDelta = (radiusKm / 110.574) * 1.1;
    const lngDelta = (radiusKm / (111.32 * cosLat)) * 1.1;

    const rows = await app.db.execute(sql`
      SELECT
        s.id,
        s.name,
        s.qr_slug AS "qrSlug",
        s.address,
        s.city,
        ST_Y(s.location) AS latitude,
        ST_X(s.location) AS longitude,
        s.timings_json AS "timingsJson",
        s.is_accepting_orders AS "isAcceptingOrders",
        ROUND(
          ST_Distance(
            s.location::geography,
            ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography
          )
        )::int AS "distanceMeters",
        (SELECT COUNT(*)::int FROM printers p WHERE p.shop_id = s.id AND p.status <> 'DISABLED') AS "totalPrinterCount",
        (SELECT COUNT(*)::int FROM printers p WHERE p.shop_id = s.id AND p.status = 'ONLINE') AS "onlinePrinterCount"
      FROM shops s
      WHERE s.is_approved = true
        AND s.location && ST_MakeEnvelope(
          ${lng - lngDelta},
          ${lat - latDelta},
          ${lng + lngDelta},
          ${lat + latDelta},
          4326
        )
        AND ST_DWithin(
          s.location::geography,
          ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
          ${radiusMeters}
        )
      ORDER BY "distanceMeters" ASC, s.created_at DESC
      LIMIT ${limit}
    `);

    return reply.send({ shops: rows.rows });
  });

  // ── PUBLIC / CUSTOMER: QR code deep-link resolution (/s/:qrSlug?printerId=...) ──
  app.get("/s/:qrSlug", async (req, reply) => {
    const { qrSlug } = req.params as { qrSlug: string };
    if (!qrSlugSchema.safeParse(qrSlug).success) {
      return reply.code(400).send({ error: "Invalid QR slug format" });
    }
    const { printerId } = req.query as { printerId?: string };

    const shop = await app.db.query.shops.findFirst({
      where: and(eq(shops.qrSlug, qrSlug), eq(shops.isApproved, true)),
      columns: {
        id: true,
        name: true,
        qrSlug: true,
        address: true,
        city: true,
        timingsJson: true,
        isAcceptingOrders: true,
      },
    });

    if (!shop) {
      return reply.code(404).send({ error: "Shop not found or currently unavailable" });
    }

    const shopPrinters = await app.db.query.printers.findMany({
      where: and(eq(printers.shopId, shop.id), ne(printers.status, "DISABLED")),
      columns: {
        id: true,
        displayName: true,
        capabilitiesJson: true,
        pricingJson: true,
        paperStockRemaining: true,
        status: true,
      },
    });

    const selectedPrinterId =
      printerId && shopPrinters.some((p) => p.id === printerId) ? printerId : null;

    return reply.send({
      shop,
      printers: shopPrinters,
      selectedPrinterId,
    });
  });
}
