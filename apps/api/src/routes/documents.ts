import crypto from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { documents, orders } from "@printflow/db";
import { hasR2Config } from "../config/env.ts";
import {
  ALLOWED_MIME_TYPES,
  MAX_FILE_SIZE_BYTES,
  convertImageToA4Pdf,
  inspectPdfBytes,
  verifyMagicBytes,
  type AllowedMimeType,
} from "../lib/pdfInspect.ts";
import { DOC_CONVERT_QUEUE, getQueue } from "../lib/queue.ts";
import {
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
  deleteObject,
  getObjectBytes,
  putObjectBytes,
  verifyLocalStorageToken,
} from "../lib/storage.ts";
import { requireAuth } from "../middleware/auth.ts";

const presignSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  mimeType: z.enum(ALLOWED_MIME_TYPES),
  fileSizeBytes: z.number().int().positive().max(MAX_FILE_SIZE_BYTES),
});

const uuidSchema = z.string().uuid();

function sanitizeExt(filename: string, mimeType: AllowedMimeType): string {
  const map: Record<AllowedMimeType, string> = {
    "application/pdf": "pdf",
    "image/jpeg": "jpg",
    "image/png": "png",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  };
  return map[mimeType] || pathExtFallback(filename);
}

function pathExtFallback(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return m ? m[1] : "bin";
}

export async function documentRoutes(app: FastifyInstance): Promise<void> {
  if (!hasR2Config) {
    app.addContentTypeParser(
      [...ALLOWED_MIME_TYPES, "application/octet-stream"],
      { parseAs: "buffer", bodyLimit: MAX_FILE_SIZE_BYTES + 1024 },
      (_req, body, done) => {
        done(null, body);
      },
    );

    app.put("/internal-storage/upload", async (req, reply) => {
      const { token } = req.query as { token?: string };
      const claims = token ? verifyLocalStorageToken(token) : null;
      if (!claims || claims.op !== "PUT") {
        return reply.code(403).send({ error: "Invalid or expired upload token" });
      }
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_FILE_SIZE_BYTES) {
        return reply.code(400).send({ error: "Invalid file payload" });
      }
      await putObjectBytes(claims.key, body, claims.contentType ?? "application/octet-stream");
      return reply.code(200).send({ ok: true });
    });

    app.get("/internal-storage/download", async (req, reply) => {
      const { token } = req.query as { token?: string };
      const claims = token ? verifyLocalStorageToken(token) : null;
      if (!claims || claims.op !== "GET") {
        return reply.code(403).send({ error: "Invalid or expired download token" });
      }
      const bytes = await getObjectBytes(claims.key);
      if (!bytes) return reply.code(404).send({ error: "File not found" });
      return reply.type("application/pdf").send(bytes);
    });
  }

  // ── 1. Issue 5-minute presigned PUT URL (strict MIME + 25MB cap + 24h auto-expiry) ──
  app.post("/documents/presign-upload", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = presignSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid file metadata", details: parsed.error.flatten() });
    }
    const { filename, mimeType, fileSizeBytes } = parsed.data;
    const ext = sanitizeExt(filename, mimeType);
    const fileId = crypto.randomUUID();
    const originalS3Key = `uploads/${req.auth!.userId}/${fileId}/original.${ext}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const [doc] = await app.db
      .insert(documents)
      .values({
        userId: req.auth!.userId,
        originalS3Key,
        originalFilename: filename,
        mimeType,
        fileSizeBytes,
        conversionStatus: "UPLOADED",
        expiresAt,
      })
      .returning();

    const uploadUrl = await createPresignedUploadUrl(originalS3Key, mimeType, fileSizeBytes, 300);

    return reply.code(201).send({
      documentId: doc.id,
      uploadUrl,
      expiresInSeconds: 300,
    });
  });

  // ── 2. Complete upload once -> copy to immutable verified/ key & delete upload-stage key ──
  app.post("/documents/:documentId/complete", { preHandler: [requireAuth] }, async (req, reply) => {
    const { documentId } = req.params as { documentId: string };
    if (!uuidSchema.safeParse(documentId).success) {
      return reply.code(400).send({ error: "Invalid documentId" });
    }

    const doc = await app.db.query.documents.findFirst({ where: eq(documents.id, documentId) });
    if (!doc) return reply.code(404).send({ error: "Document not found" });
    if (doc.userId !== req.auth!.userId) {
      return reply.code(403).send({ error: "Forbidden: you do not own this document" });
    }
    if (doc.deletedAt || doc.expiresAt <= new Date()) {
      return reply.code(410).send({ error: "Document expired or deleted" });
    }
    if (doc.conversionStatus !== "UPLOADED") {
      return reply.code(409).send({ error: "Document has already been finalized" });
    }

    const bytes = await getObjectBytes(doc.originalS3Key);
    if (!bytes) {
      return reply.code(400).send({ error: "Uploaded file not found in storage yet" });
    }
    if (bytes.length > MAX_FILE_SIZE_BYTES) {
      await deleteObject(doc.originalS3Key);
      await app.db
        .update(documents)
        .set({ conversionStatus: "FAILED", errorMessage: "File exceeds 25 MB limit" })
        .where(eq(documents.id, doc.id));
      return reply.code(400).send({ error: "File exceeds 25 MB limit" });
    }

    const declaredMime = doc.mimeType as AllowedMimeType;
    if (!verifyMagicBytes(bytes, declaredMime)) {
      await deleteObject(doc.originalS3Key);
      await app.db
        .update(documents)
        .set({ conversionStatus: "FAILED", errorMessage: "File contents do not match declared file type" })
        .where(eq(documents.id, doc.id));
      return reply.code(400).send({ error: "Invalid file signature: file contents do not match declared type" });
    }

    // Separate immutable key that the client NEVER received a presigned PUT URL for
    const verifiedPdfKey = `verified/${req.auth!.userId}/${doc.id}/print.pdf`;

    // Path A: Native PDF -> inspect, copy to immutable verified/ key, delete upload-stage file
    if (declaredMime === "application/pdf") {
      const inspected = await inspectPdfBytes(bytes);
      if (!inspected.ok) {
        await deleteObject(doc.originalS3Key);
        await app.db
          .update(documents)
          .set({ conversionStatus: "FAILED", errorMessage: inspected.reason })
          .where(eq(documents.id, doc.id));
        return reply.code(400).send({ error: inspected.reason });
      }

      await putObjectBytes(verifiedPdfKey, bytes, "application/pdf");
      await deleteObject(doc.originalS3Key);

      const [updated] = await app.db
        .update(documents)
        .set({
          convertedPdfS3Key: verifiedPdfKey,
          pageCount: inspected.pageCount,
          sha256Hash: inspected.sha256Hash,
          conversionStatus: "READY",
          errorMessage: null,
        })
        .where(eq(documents.id, doc.id))
        .returning();

      return reply.send({ document: updated });
    }

    // Path B: JPG / PNG -> convert to A4 PDF, save to immutable verified/ key, delete upload-stage image
    if (declaredMime === "image/jpeg" || declaredMime === "image/png") {
      try {
        const { pdfBytes, pageCount, sha256Hash } = await convertImageToA4Pdf(bytes, declaredMime);
        await putObjectBytes(verifiedPdfKey, pdfBytes, "application/pdf");
        await deleteObject(doc.originalS3Key);

        const [updated] = await app.db
          .update(documents)
          .set({
            convertedPdfS3Key: verifiedPdfKey,
            pageCount,
            sha256Hash,
            conversionStatus: "READY",
            errorMessage: null,
          })
          .where(eq(documents.id, doc.id))
          .returning();

        return reply.send({ document: updated });
      } catch {
        await deleteObject(doc.originalS3Key);
        await app.db
          .update(documents)
          .set({ conversionStatus: "FAILED", errorMessage: "Corrupted image file" })
          .where(eq(documents.id, doc.id));
        return reply.code(400).send({ error: "Corrupted image file" });
      }
    }

    // Path C: DOCX / PPT / PPTX -> enqueue for sandboxed LibreOffice Docker worker via pg-boss
    await app.db
      .update(documents)
      .set({ conversionStatus: "CONVERTING" })
      .where(eq(documents.id, doc.id));

    const queue = await getQueue();
    await queue.send(DOC_CONVERT_QUEUE, { documentId: doc.id });

    return reply.code(202).send({
      documentId: doc.id,
      conversionStatus: "CONVERTING",
    });
  });

  // ── 3. Get document metadata + 2-minute preview URL (enforces expiresAt & deletedAt) ──
  app.get("/documents/:documentId", { preHandler: [requireAuth] }, async (req, reply) => {
    const { documentId } = req.params as { documentId: string };
    if (!uuidSchema.safeParse(documentId).success) {
      return reply.code(400).send({ error: "Invalid documentId" });
    }

    const doc = await app.db.query.documents.findFirst({ where: eq(documents.id, documentId) });
    if (!doc) return reply.code(404).send({ error: "Document not found" });
    if (req.auth!.role !== "SUPER_ADMIN" && doc.userId !== req.auth!.userId) {
      return reply.code(403).send({ error: "Forbidden: you do not own this document" });
    }
    if (doc.deletedAt || doc.expiresAt <= new Date()) {
      return reply.code(410).send({ error: "Document expired or permanently deleted" });
    }

    const previewUrl =
      doc.conversionStatus === "READY" && doc.convertedPdfS3Key
        ? await createPresignedDownloadUrl(doc.convertedPdfS3Key, 120)
        : null;

    return reply.send({
      document: {
        id: doc.id,
        originalFilename: doc.originalFilename,
        mimeType: doc.mimeType,
        fileSizeBytes: doc.fileSizeBytes,
        pageCount: doc.pageCount,
        conversionStatus: doc.conversionStatus,
        errorMessage: doc.errorMessage,
        expiresAt: doc.expiresAt,
      },
      previewUrl,
    });
  });

  // ── 4. Zero-retention immediate deletion (blocked while an active paid print job is in progress) ──
  app.delete("/documents/:documentId", { preHandler: [requireAuth] }, async (req, reply) => {
    const { documentId } = req.params as { documentId: string };
    if (!uuidSchema.safeParse(documentId).success) {
      return reply.code(400).send({ error: "Invalid documentId" });
    }

    const doc = await app.db.query.documents.findFirst({ where: eq(documents.id, documentId) });
    if (!doc) return reply.code(404).send({ error: "Document not found" });
    if (req.auth!.role !== "SUPER_ADMIN" && doc.userId !== req.auth!.userId) {
      return reply.code(403).send({ error: "Forbidden: you do not own this document" });
    }

    const activeOrder = await app.db.query.orders.findFirst({
      where: and(
        eq(orders.documentId, doc.id),
        inArray(orders.status, ["PAID", "QUEUED", "PRINTING"]),
      ),
      columns: { id: true },
    });
    if (activeOrder) {
      return reply.code(409).send({ error: "Cannot delete document while a print job is in progress" });
    }

    await deleteObject(doc.originalS3Key);
    if (doc.convertedPdfS3Key && doc.convertedPdfS3Key !== doc.originalS3Key) {
      await deleteObject(doc.convertedPdfS3Key);
    }

    await app.db
      .update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.id, doc.id));

    return reply.send({ ok: true, deleted: true });
  });
}
