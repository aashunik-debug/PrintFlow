import crypto from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { documents, orders, printers, shops, users } from "@printflow/db";
import { env } from "../config/env.ts";
import { computePrinterEta } from "../lib/eta.ts";
import {
  MAX_MERGED_PAGES,
  MAX_MERGED_PDF_BYTES,
  generateCounterQrPosterPdf,
  generateGstInvoicePdf,
  mergePdfBuffers,
} from "../lib/pdfTools.ts";
import {
  calculateOrderPrice,
  printConfigSchema,
  type PrinterCapabilities,
  type PrinterPricing,
} from "../lib/pricing.ts";
import { deleteObject, getObjectBytes, putObjectBytes } from "../lib/storage.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeFilenameToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "file";
}

const quoteSchema = z.object({
  shopId: z.string().uuid(),
  printerId: z.string().uuid(),
  documentId: z.string().uuid().optional(),
  pageCount: z.number().int().min(1).max(1000).optional(),
  printConfig: printConfigSchema,
});

const mergeDocsSchema = z.object({
  documentIds: z.array(z.string().uuid()).min(2).max(10),
  title: z.string().trim().min(1).max(120).optional(),
});

export async function printEngineRoutes(app: FastifyInstance) {
  // POST /orders/quote — Live server-side price + queue-based ETA before checkout
  app.post("/orders/quote", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = quoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid quote request", details: parsed.error.flatten() });
    }
    const { shopId, printerId, documentId, pageCount, printConfig } = parsed.data;

    const [shop] = await app.db
      .select()
      .from(shops)
      .where(eq(shops.id, shopId))
      .limit(1);
    if (!shop || !shop.isApproved || !shop.isAcceptingOrders) {
      return reply.code(400).send({ error: "Shop is not available for orders" });
    }

    const [printer] = await app.db
      .select()
      .from(printers)
      .where(and(eq(printers.id, printerId), eq(printers.shopId, shopId)))
      .limit(1);
    if (!printer || printer.status === "DISABLED") {
      return reply.code(400).send({ error: "Selected printer is not available" });
    }

    let resolvedPages = pageCount ?? 0;
    if (documentId) {
      const [doc] = await app.db
        .select()
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.userId, req.auth!.userId)))
        .limit(1);
      if (!doc) {
        return reply.code(404).send({ error: "Document not found" });
      }
      if (doc.deletedAt || doc.expiresAt.getTime() <= Date.now()) {
        return reply.code(410).send({ error: "Document has expired or been deleted" });
      }
      if (doc.conversionStatus !== "READY" || !doc.pageCount) {
        return reply.code(409).send({ error: "Document is not ready for printing yet" });
      }
      resolvedPages = doc.pageCount;
    }

    if (!resolvedPages || resolvedPages < 1) {
      return reply.code(400).send({ error: "Provide either a READY documentId or pageCount >= 1" });
    }

    let quote;
    try {
      quote = calculateOrderPrice({
        docPageCount: resolvedPages,
        config: printConfig,
        capabilities: printer.capabilitiesJson as PrinterCapabilities,
        pricing: printer.pricingJson as PrinterPricing,
        commissionBps: shop.commissionBps,
      });
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message ?? "Invalid print options" });
    }

    const eta = await computePrinterEta(app.db, printer.id, quote.totalSheets);
    const isPrinterOnline = printer.status === "ONLINE";
    const availabilityWarning = isPrinterOnline
      ? null
      : `Printer is currently ${printer.status} — your job will print as soon as it comes back online.`;

    return reply.send({
      quote,
      eta,
      isPrinterOnline,
      availabilityWarning,
      printer: {
        id: printer.id,
        displayName: printer.displayName,
        status: printer.status,
      },
    });
  });

  // POST /documents/merge — Merge 2–10 caller-owned READY PDFs in exact requested order
  app.post("/documents/merge", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = mergeDocsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid merge request", details: parsed.error.flatten() });
    }

    const { documentIds, title } = parsed.data;
    const uniqueIds = Array.from(new Set(documentIds));
    const userId = req.auth!.userId;

    const foundDocs = await app.db
      .select()
      .from(documents)
      .where(and(inArray(documents.id, uniqueIds), eq(documents.userId, userId)));

    const docMap = new Map(foundDocs.map((d) => [d.id, d]));
    const now = Date.now();

    // Pre-load memory & page-count DoS guard before reading any bytes from storage
    let estimatedTotalBytes = 0;
    let estimatedTotalPages = 0;
    for (const docId of documentIds) {
      const doc = docMap.get(docId);
      if (!doc) {
        return reply.code(404).send({ error: "One or more documents not found" });
      }
      if (doc.deletedAt || doc.expiresAt.getTime() <= now) {
        return reply.code(410).send({ error: "One or more documents have expired or been deleted" });
      }
      if (doc.conversionStatus !== "READY" || !doc.convertedPdfS3Key) {
        return reply.code(409).send({ error: "All documents must be READY before merging" });
      }
      estimatedTotalBytes += doc.fileSizeBytes;
      estimatedTotalPages += doc.pageCount ?? 1;
    }

    if (estimatedTotalBytes > MAX_MERGED_PDF_BYTES) {
      return reply.code(413).send({ error: "Combined documents exceed 25 MB merge limit" });
    }
    if (estimatedTotalPages > MAX_MERGED_PAGES) {
      return reply.code(400).send({ error: `Combined documents exceed ${MAX_MERGED_PAGES}-page merge limit` });
    }

    const bufferCache = new Map<string, Buffer>();
    const buffers: Buffer[] = [];
    for (const docId of documentIds) {
      let bytes = bufferCache.get(docId);
      if (!bytes) {
        const doc = docMap.get(docId)!;
        const loaded = await getObjectBytes(doc.convertedPdfS3Key!);
        if (!loaded) {
          return reply.code(410).send({ error: "Stored PDF bytes are no longer available" });
        }
        bytes = loaded;
        bufferCache.set(docId, bytes);
      }
      buffers.push(bytes);
    }

    let merged;
    try {
      merged = await mergePdfBuffers(buffers);
    } catch (err: any) {
      const msg = err?.message ?? "Failed to merge PDFs";
      const code = msg.includes("25 MB") ? 413 : 400;
      return reply.code(code).send({ error: msg });
    }

    const newId = crypto.randomUUID();
    const verifiedKey = `verified/${userId}/${newId}.pdf`;
    const sha256Hash = crypto.createHash("sha256").update(merged.pdfBytes).digest("hex");
    await putObjectBytes(verifiedKey, merged.pdfBytes, "application/pdf");

    const safeTitle = (title ?? `Merged-${documentIds.length}-files`).replace(/\.pdf$/i, "") + ".pdf";
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    try {
      const [created] = await app.db
        .insert(documents)
        .values({
          id: newId,
          userId,
          originalS3Key: verifiedKey,
          convertedPdfS3Key: verifiedKey,
          originalFilename: safeTitle,
          mimeType: "application/pdf",
          fileSizeBytes: merged.pdfBytes.length,
          pageCount: merged.pageCount,
          sha256Hash,
          conversionStatus: "READY",
          expiresAt,
        })
        .returning();

      return reply.code(201).send({ document: created });
    } catch (err) {
      await deleteObject(verifiedKey);
      throw err;
    }
  });

  // GET /documents/:documentId/preview-file — Strict owner-only PDF bytes for PDF.js preview
  app.get<{ Params: { documentId: string } }>(
    "/documents/:documentId/preview-file",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { documentId } = req.params;
      if (!UUID_REGEX.test(documentId)) {
        return reply.code(400).send({ error: "Invalid document ID format" });
      }

      const [doc] = await app.db
        .select()
        .from(documents)
        .where(eq(documents.id, documentId))
        .limit(1);

      if (!doc || doc.userId !== req.auth!.userId) {
        return reply.code(404).send({ error: "Document not found" });
      }
      if (doc.deletedAt || doc.expiresAt.getTime() <= Date.now()) {
        return reply.code(410).send({ error: "Document has expired or been deleted" });
      }
      if (doc.conversionStatus !== "READY" || !doc.convertedPdfS3Key) {
        return reply.code(409).send({ error: "Document preview is not ready yet" });
      }

      const bytes = await getObjectBytes(doc.convertedPdfS3Key);
      if (!bytes) {
        return reply.code(410).send({ error: "Document file is no longer available" });
      }

      return reply
        .header("Content-Type", "application/pdf")
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(bytes);
    },
  );

  // GET /orders/:id/invoice — Downloadable GST Digital PDF Invoice (Customer / Shop Owner / Admin)
  app.get<{ Params: { id: string } }>(
    "/orders/:id/invoice",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id } = req.params;
      if (!UUID_REGEX.test(id)) {
        return reply.code(400).send({ error: "Invalid order ID format" });
      }

      const [order] = await app.db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order) {
        return reply.code(404).send({ error: "Order not found" });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, order.shopId)).limit(1);
      const isCustomer = order.customerId === req.auth!.userId;
      const isShopOwner = shop?.ownerId === req.auth!.userId;
      const isAdmin = req.auth!.role === "SUPER_ADMIN";

      if (!isCustomer && !isShopOwner && !isAdmin) {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const paidStatuses = new Set(["PAID", "QUEUED", "PRINTING", "READY", "COLLECTED", "REFUNDED"]);
      if (!paidStatuses.has(order.status)) {
        return reply.code(409).send({ error: "Invoice is available only after payment is completed" });
      }

      const [customer] = await app.db
        .select({ name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, order.customerId))
        .limit(1);

      const [doc] = await app.db
        .select({ originalFilename: documents.originalFilename })
        .from(documents)
        .where(eq(documents.id, order.documentId))
        .limit(1);

      const pdfBytes = await generateGstInvoicePdf({
        orderCode: order.orderCode,
        dailyTokenNo: order.dailyTokenNo,
        status: order.status,
        paidAt: order.paidAt,
        shopName: shop?.name ?? "PrintFlow Partner Shop",
        shopAddress: shop?.address ?? "",
        shopCity: shop?.city ?? "",
        customerName: customer?.name ?? "PrintFlow Customer",
        customerEmail: customer?.email ?? null,
        documentName: doc?.originalFilename ?? "Document.pdf",
        printConfig: (order.printConfigJson ?? {}) as Record<string, unknown>,
        priceBreakdown: (order.priceBreakdownJson ?? {}) as Record<string, unknown>,
        totalPaise: order.totalPaise,
      });

      const safeCode = safeFilenameToken(order.orderCode);
      return reply
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", `attachment; filename="invoice-${safeCode}.pdf"`)
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(pdfBytes);
    },
  );

  // GET /shops/:shopId/qr-poster — 1-Click Printable A4 Shop Counter QR Standee PDF
  app.get<{ Params: { shopId: string } }>(
    "/shops/:shopId/qr-poster",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params;
      if (!UUID_REGEX.test(shopId)) {
        return reply.code(400).send({ error: "Invalid shop ID format" });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) {
        return reply.code(404).send({ error: "Shop not found" });
      }
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.code(403).send({ error: "Forbidden: you do not own this shop" });
      }

      const pdfBytes = await generateCounterQrPosterPdf({
        shopName: shop.name,
        address: shop.address,
        city: shop.city,
        qrSlug: shop.qrSlug,
        appUrl: env.APP_URL,
      });

      const safeSlug = safeFilenameToken(shop.qrSlug);
      return reply
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", `attachment; filename="qr-poster-${safeSlug}.pdf"`)
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(pdfBytes);
    },
  );
}
