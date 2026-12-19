import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { documents, users } from "@printflow/db";
import { buildApp } from "../src/app.ts";
import { putObjectBytes } from "../src/lib/storage.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("Step 5 Hardened Presigned Uploads, Swap Defense & Zero-Retention Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = Date.now();
  const userAEmail = `doc_a_${suffix}@printflow.test`;
  const userBEmail = `doc_b_${suffix}@printflow.test`;
  let tokenA = "";
  let tokenB = "";
  let pdfDocId = "";
  let pdfUploadUrl = "";

  before(async () => {
    app = await buildApp();
    const rA = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Student A", email: userAEmail, password: "Password123!" },
    });
    tokenA = rA.json().accessToken;

    const rB = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { name: "Student B", email: userBEmail, password: "Password123!" },
    });
    tokenB = rB.json().accessToken;
  });

  after(async () => {
    await app.db.delete(users).where(eq(users.email, userAEmail));
    await app.db.delete(users).where(eq(users.email, userBEmail));
    await app.close();
  });

  it("rejects disallowed MIME types (.exe) and files larger than 25 MB", async () => {
    const exeRes = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "virus.exe", mimeType: "application/x-msdownload", fileSizeBytes: 1024 },
    });
    assert.equal(exeRes.statusCode, 400);

    const hugeRes = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "textbook.pdf", mimeType: "application/pdf", fileSizeBytes: 30 * 1024 * 1024 },
    });
    assert.equal(hugeRes.statusCode, 400);
  });

  it("uploads a real 3-page PDF, copies to immutable verified/ key, and extracts exact pageCount=3", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.addPage();
    pdf.addPage();
    const pdfBytes = Buffer.from(await pdf.save());

    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "notes.pdf", mimeType: "application/pdf", fileSizeBytes: pdfBytes.length },
    });
    assert.equal(pre.statusCode, 201);
    const { documentId, uploadUrl } = pre.json();
    pdfDocId = documentId;
    pdfUploadUrl = uploadUrl;

    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    const put = await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: pdfBytes,
    });
    assert.equal(put.statusCode, 200);

    const complete = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(complete.statusCode, 200);
    assert.equal(complete.json().document.conversionStatus, "READY");
    assert.equal(complete.json().document.pageCount, 3);
    assert.ok(String(complete.json().document.convertedPdfS3Key).startsWith("verified/"));
  });

  it("defends against post-pricing PDF swap attack and blocks re-calling /complete", async () => {
    // Re-calling /complete must return 409 Conflict
    const reComplete = await app.inject({
      method: "POST",
      url: `/documents/${pdfDocId}/complete`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(reComplete.statusCode, 409);

    // Even if attacker reuses the still-valid PUT URL to upload a 1-page spoof PDF...
    const spoofPdf = await PDFDocument.create();
    spoofPdf.addPage();
    const spoofBytes = Buffer.from(await spoofPdf.save());
    const uploadPath = new URL(pdfUploadUrl).pathname + new URL(pdfUploadUrl).search;
    await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: spoofBytes,
    });

    // ...the verified print PDF served by GET /documents/:id MUST STILL be the immutable 3-page PDF!
    const meta = await app.inject({
      method: "GET",
      url: `/documents/${pdfDocId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const dlPath = new URL(meta.json().previewUrl).pathname + new URL(meta.json().previewUrl).search;
    const dl = await app.inject({ method: "GET", url: dlPath });
    assert.equal(dl.statusCode, 200);
    const verifiedDoc = await PDFDocument.load(dl.rawPayload);
    assert.equal(verifiedDoc.getPageCount(), 3);
  });

  it("converts uploaded PNG image into a valid 1-page A4 PDF automatically", async () => {
    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "id-card.png", mimeType: "image/png", fileSizeBytes: TINY_PNG.length },
    });
    const { documentId, uploadUrl } = pre.json();

    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "image/png" },
      payload: TINY_PNG,
    });

    const complete = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(complete.statusCode, 200);
    assert.equal(complete.json().document.conversionStatus, "READY");
    assert.equal(complete.json().document.pageCount, 1);

    await app.inject({
      method: "DELETE",
      url: `/documents/${documentId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
  });

  it("blocks magic-byte spoofing (.exe disguised as application/pdf)", async () => {
    const fakePdf = Buffer.from("MZ_FAKE_WINDOWS_EXECUTABLE_PAYLOAD");
    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "spoofed.pdf", mimeType: "application/pdf", fileSizeBytes: fakePdf.length },
    });
    const { documentId, uploadUrl } = pre.json();

    const uploadPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;
    await app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "application/pdf" },
      payload: fakePdf,
    });

    const complete = await app.inject({
      method: "POST",
      url: `/documents/${documentId}/complete`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(complete.statusCode, 400);
    assert.ok(String(complete.json().error).includes("Invalid file signature"));
  });

  it("blocks sibling-directory path traversal in local storage", async () => {
    await assert.rejects(
      () => putObjectBytes("../.local-storage-evil/escape.pdf", Buffer.from("x"), "application/pdf"),
      /path traversal/i,
    );
  });

  it("blocks cross-user IDOR on document read and delete", async () => {
    const readAttempt = await app.inject({
      method: "GET",
      url: `/documents/${pdfDocId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(readAttempt.statusCode, 403);

    const delAttempt = await app.inject({
      method: "DELETE",
      url: `/documents/${pdfDocId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(delAttempt.statusCode, 403);
  });

  it("returns 410 Gone for expired documents even before deletion", async () => {
    const pre = await app.inject({
      method: "POST",
      url: "/documents/presign-upload",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { filename: "old.pdf", mimeType: "application/pdf", fileSizeBytes: 512 },
    });
    const expId = pre.json().documentId;
    await app.db
      .update(documents)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(documents.id, expId));

    const res = await app.inject({
      method: "GET",
      url: `/documents/${expId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(res.statusCode, 410);
  });

  it("enforces zero-retention deletion and returns 410 Gone after owner deletes document", async () => {
    const del = await app.inject({
      method: "DELETE",
      url: `/documents/${pdfDocId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(del.statusCode, 200);

    const afterDel = await app.inject({
      method: "GET",
      url: `/documents/${pdfDocId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(afterDel.statusCode, 410);
  });
});
