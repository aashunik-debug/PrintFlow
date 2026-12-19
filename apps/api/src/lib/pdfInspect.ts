import crypto from "node:crypto";
import { PDFDocument } from "pdf-lib";

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_PAGE_COUNT = 300;

export const ALLOWED_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

export function verifyMagicBytes(bytes: Buffer, declaredMime: AllowedMimeType): boolean {
  if (bytes.length < 8) return false;
  switch (declaredMime) {
    case "application/pdf":
      return bytes.subarray(0, 5).toString("ascii") === "%PDF-";
    case "image/png":
      return (
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      // OOXML ZIP header: PK\x03\x04
      return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
    case "application/vnd.ms-powerpoint":
      // Legacy OLE2 compound document header
      return bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
    default:
      return false;
  }
}

export async function inspectPdfBytes(bytes: Buffer): Promise<
  | { ok: true; pageCount: number; sha256Hash: string }
  | { ok: false; reason: string }
> {
  try {
    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: false });
    const pageCount = pdfDoc.getPageCount();
    if (pageCount < 1) {
      return { ok: false, reason: "PDF contains zero pages" };
    }
    if (pageCount > MAX_PAGE_COUNT) {
      return {
        ok: false,
        reason: `PDF exceeds the maximum limit of ${MAX_PAGE_COUNT} pages (found ${pageCount})`,
      };
    }
    const sha256Hash = crypto.createHash("sha256").update(bytes).digest("hex");
    return { ok: true, pageCount, sha256Hash };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes("encrypted") || msg.toLowerCase().includes("password")) {
      return {
        ok: false,
        reason: "Password-protected PDFs cannot be printed. Please unlock and re-upload.",
      };
    }
    return { ok: false, reason: "Corrupted or unreadable PDF file" };
  }
}

export async function convertImageToA4Pdf(
  bytes: Buffer,
  mime: "image/jpeg" | "image/png",
): Promise<{ pdfBytes: Buffer; pageCount: 1; sha256Hash: string }> {
  const pdfDoc = await PDFDocument.create();
  const img = mime === "image/png" ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);

  // Standard A4 in PDF points (595.28 x 841.89) with 24pt margin
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 24;
  const maxW = pageWidth - margin * 2;
  const maxH = pageHeight - margin * 2;
  const scale = Math.min(maxW / img.width, maxH / img.height, 1);
  const drawW = img.width * scale;
  const drawH = img.height * scale;

  const page = pdfDoc.addPage([pageWidth, pageHeight]);
  page.drawImage(img, {
    x: (pageWidth - drawW) / 2,
    y: (pageHeight - drawH) / 2,
    width: drawW,
    height: drawH,
  });

  const saved = Buffer.from(await pdfDoc.save());
  const sha256Hash = crypto.createHash("sha256").update(saved).digest("hex");
  return { pdfBytes: saved, pageCount: 1, sha256Hash };
}
