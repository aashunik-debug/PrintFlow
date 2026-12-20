import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { encodeQrMatrix } from "./qrEncoder.ts";

export const MAX_MERGED_PDF_BYTES = 26_214_400; // 25 MB DB limit
export const MAX_MERGED_PAGES = 500;

function safeAscii(text: string): string {
  return text.replace(/[^\x20-\x7E]/g, " ").trim();
}

function formatInrFromPaise(paise: number): string {
  const rupees = (paise / 100).toFixed(2);
  return `Rs. ${rupees}`;
}

export async function mergePdfBuffers(
  buffers: Buffer[],
): Promise<{ pdfBytes: Buffer; pageCount: number }> {
  if (buffers.length < 2 || buffers.length > 10) {
    throw new Error("Provide between 2 and 10 PDF documents to merge");
  }

  const merged = await PDFDocument.create();
  let totalPages = 0;

  for (const buf of buffers) {
    const src = await PDFDocument.load(buf, { ignoreEncryption: false });
    const count = src.getPageCount();
    totalPages += count;
    if (totalPages > MAX_MERGED_PAGES) {
      throw new Error(`Merged document exceeds maximum limit of ${MAX_MERGED_PAGES} pages`);
    }
    const indices = Array.from({ length: count }, (_, i) => i);
    const copiedPages = await merged.copyPages(src, indices);
    for (const page of copiedPages) {
      merged.addPage(page);
    }
  }

  const saved = await merged.save();
  const pdfBytes = Buffer.from(saved);
  if (pdfBytes.length > MAX_MERGED_PDF_BYTES) {
    throw new Error("Merged PDF exceeds maximum allowed size of 25 MB");
  }

  return { pdfBytes, pageCount: totalPages };
}

export async function generateGstInvoicePdf(params: {
  orderCode: string;
  dailyTokenNo: number | null;
  status: string;
  paidAt: Date | null;
  shopName: string;
  shopAddress: string;
  shopCity: string;
  customerName: string;
  customerEmail: string | null;
  documentName: string;
  printConfig: Record<string, unknown>;
  priceBreakdown: Record<string, unknown>;
  totalPaise: number;
}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595.28, 841.89]); // A4 portrait
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const navy = rgb(0.06, 0.11, 0.22);
  const accent = rgb(0.15, 0.39, 0.92);
  const muted = rgb(0.38, 0.43, 0.52);
  const dark = rgb(0.1, 0.12, 0.16);
  const line = rgb(0.86, 0.89, 0.94);

  // Header Banner
  page.drawRectangle({ x: 0, y: 750, width: 595.28, height: 91.89, color: navy });
  page.drawText("PRINTFLOW", { x: 42, y: 798, size: 22, font: bold, color: rgb(1, 1, 1) });
  page.drawText("SMART DIGITAL PRINTING PLATFORM — TAX INVOICE", {
    x: 42,
    y: 775,
    size: 10,
    font,
    color: rgb(0.75, 0.84, 0.98),
  });
  page.drawText(`INVOICE #INV-${safeAscii(params.orderCode)}`, {
    x: 345,
    y: 798,
    size: 11,
    font: bold,
    color: rgb(1, 1, 1),
  });
  page.drawText(`Status: ${safeAscii(params.status)}`, {
    x: 345,
    y: 778,
    size: 10,
    font,
    color: rgb(0.55, 0.93, 0.72),
  });

  const dateStr = (params.paidAt ?? new Date()).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });

  let y = 718;
  page.drawText("PRINT SHOP DETAILS", { x: 42, y, size: 9, font: bold, color: accent });
  page.drawText("BILLED TO", { x: 320, y, size: 9, font: bold, color: accent });
  y -= 16;
  page.drawText(safeAscii(params.shopName).slice(0, 42), { x: 42, y, size: 11, font: bold, color: dark });
  page.drawText(safeAscii(params.customerName || "PrintFlow Customer").slice(0, 38), {
    x: 320,
    y,
    size: 11,
    font: bold,
    color: dark,
  });
  y -= 15;
  page.drawText(safeAscii(`${params.shopAddress}, ${params.shopCity}`).slice(0, 46), {
    x: 42,
    y,
    size: 9.5,
    font,
    color: muted,
  });
  page.drawText(safeAscii(params.customerEmail || "Guest Session").slice(0, 42), {
    x: 320,
    y,
    size: 9.5,
    font,
    color: muted,
  });

  y -= 28;
  page.drawLine({ start: { x: 42, y }, end: { x: 553, y }, thickness: 1, color: line });
  y -= 20;

  page.drawText(`Order Code: ${safeAscii(params.orderCode)}`, { x: 42, y, size: 10, font: bold, color: dark });
  page.drawText(`Daily Token: #${params.dailyTokenNo ?? "-"}`, { x: 245, y, size: 10, font: bold, color: accent });
  page.drawText(`Date (IST): ${safeAscii(dateStr)}`, { x: 375, y, size: 9.5, font, color: muted });

  y -= 26;
  page.drawRectangle({ x: 42, y: y - 6, width: 511, height: 24, color: rgb(0.95, 0.97, 1) });
  page.drawText("PRINT JOB SPECIFICATION", { x: 50, y: y + 2, size: 9.5, font: bold, color: navy });
  page.drawText("AMOUNT", { x: 475, y: y + 2, size: 9.5, font: bold, color: navy });

  const cfg = params.printConfig;
  const bd = params.priceBreakdown;
  const specLines = [
    `Document: ${safeAscii(params.documentName).slice(0, 58)}`,
    `Mode: ${safeAscii(String(cfg.colorMode ?? "BW"))} | ${cfg.duplex ? "Double-Sided (Duplex)" : "Single-Sided"} | Paper: ${safeAscii(String(cfg.paperSize ?? "A4"))}`,
    `Orientation: ${safeAscii(String(cfg.orientation ?? "PORTRAIT"))} | Layout: ${Number(cfg.pagesPerSheet ?? 1)}-Up | Copies: ${Number(cfg.copies ?? 1)}`,
    `Page Range: ${safeAscii(String(cfg.pageRange ?? "ALL"))} | Total Sheets: ${Number(bd.totalSheets ?? bd.totalPagesPrinted ?? 1)}`,
  ];

  y -= 26;
  for (const l of specLines) {
    page.drawText(l, { x: 50, y, size: 9.5, font, color: dark });
    y -= 16;
  }

  // Exact integer-paise financial breakdown
  const platformFeePaise =
    typeof bd.platformFeePaise === "number" ? bd.platformFeePaise : Math.round(params.totalPaise * 0.05);
  const shopPrintValuePaise = Math.max(0, params.totalPaise - platformFeePaise);
  const gstOnFeePaise = Math.round((platformFeePaise * 18) / 118);

  y -= 14;
  page.drawLine({ start: { x: 42, y }, end: { x: 553, y }, thickness: 1, color: line });
  y -= 22;

  const drawRow = (label: string, val: string, isBoldRow = false) => {
    page.drawText(label, { x: 280, y, size: isBoldRow ? 11 : 10, font: isBoldRow ? bold : font, color: isBoldRow ? navy : muted });
    page.drawText(val, { x: 465, y, size: isBoldRow ? 11 : 10, font: isBoldRow ? bold : font, color: isBoldRow ? navy : dark });
    y -= 18;
  };

  drawRow("Printing Charges (Shop Value):", formatInrFromPaise(shopPrintValuePaise));
  drawRow("Platform & Convenience Fee:", formatInrFromPaise(platformFeePaise));
  drawRow("  (Includes 18% GST on Fee):", formatInrFromPaise(gstOnFeePaise));
  y -= 4;
  page.drawLine({ start: { x: 280, y: y + 10 }, end: { x: 553, y: y + 10 }, thickness: 1, color: navy });
  drawRow("GRAND TOTAL PAID:", formatInrFromPaise(params.totalPaise), true);

  // Footer
  page.drawLine({ start: { x: 42, y: 78 }, end: { x: 553, y: 78 }, thickness: 0.75, color: line });
  page.drawText(
    "This is a computer-generated PrintFlow digital tax invoice. No physical signature is required.",
    { x: 42, y: 60, size: 8.5, font, color: muted },
  );
  page.drawText("Powered by PrintFlow — Smart Digital Printing Platform", {
    x: 42,
    y: 46,
    size: 8.5,
    font: bold,
    color: accent,
  });

  const saved = await pdf.save();
  return Buffer.from(saved);
}

export async function generateCounterQrPosterPdf(params: {
  shopName: string;
  address: string;
  city: string;
  qrSlug: string;
  appUrl: string;
}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595.28, 841.89]); // A4 standee poster
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const navy = rgb(0.05, 0.09, 0.19);
  const accent = rgb(0.15, 0.39, 0.92);
  const dark = rgb(0.1, 0.12, 0.16);
  const muted = rgb(0.36, 0.42, 0.5);

  // Top hero banner
  page.drawRectangle({ x: 0, y: 690, width: 595.28, height: 151.89, color: navy });
  page.drawText("PRINTFLOW", { x: 48, y: 780, size: 30, font: bold, color: rgb(1, 1, 1) });
  page.drawText("SKIP THE QUEUE. UPLOAD, PAY VIA UPI & COLLECT.", {
    x: 48,
    y: 748,
    size: 12,
    font: bold,
    color: rgb(0.58, 0.79, 1),
  });
  page.drawText("No WhatsApp sharing. Automatic privacy deletion after printing.", {
    x: 48,
    y: 724,
    size: 10,
    font,
    color: rgb(0.84, 0.89, 0.96),
  });

  // Shop Name Card
  page.drawText(safeAscii(params.shopName).slice(0, 36), {
    x: 48,
    y: 638,
    size: 22,
    font: bold,
    color: dark,
  });
  page.drawText(safeAscii(`${params.address}, ${params.city}`).slice(0, 62), {
    x: 48,
    y: 614,
    size: 11,
    font,
    color: muted,
  });

  // High-contrast QR Standee Box
  const boxX = 157;
  const boxY = 305;
  const boxSize = 280;
  page.drawRectangle({
    x: boxX,
    y: boxY,
    width: boxSize,
    height: boxSize,
    borderColor: accent,
    borderWidth: 3,
    color: rgb(0.98, 0.99, 1),
  });

  // Real ISO/IEC 18004 scannable QR code for shop deep-link URL
  const deepLink = `${params.appUrl.replace(/\/+$/, "")}/?shop=${params.qrSlug}`;
  const qrMatrix = encodeQrMatrix(deepLink);
  const gridSize = qrMatrix.length;
  const quietZone = 24;
  const cell = (boxSize - quietZone * 2) / gridSize;
  const startX = boxX + quietZone;
  const startY = boxY + quietZone;

  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      if (qrMatrix[r][c]) {
        page.drawRectangle({
          x: startX + c * cell,
          y: startY + (gridSize - 1 - r) * cell,
          width: cell + 0.15,
          height: cell + 0.15,
          color: navy,
        });
      }
    }
  }

  // Shop Slug & Deep-Link URL
  page.drawText(`SHOP CODE: ${safeAscii(params.qrSlug)}`, {
    x: 157,
    y: 274,
    size: 13,
    font: bold,
    color: accent,
  });
  page.drawText(safeAscii(deepLink).slice(0, 68), {
    x: 48,
    y: 252,
    size: 9.5,
    font,
    color: muted,
  });

  // 3-Step Instructions
  page.drawRectangle({ x: 48, y: 110, width: 499, height: 118, color: rgb(0.95, 0.97, 1) });
  page.drawText("HOW TO PRINT IN 30 SECONDS", { x: 66, y: 204, size: 11, font: bold, color: navy });
  page.drawText("1. Open PrintFlow and scan this QR code (or enter the Shop Code above).", {
    x: 66,
    y: 180,
    size: 10,
    font,
    color: dark,
  });
  page.drawText("2. Upload your PDF, Word, PPT, or images and pick copies, color, or 2-Up/4-Up.", {
    x: 66,
    y: 158,
    size: 10,
    font,
    color: dark,
  });
  page.drawText("3. Pay online via UPI and collect your printout using your private 4-digit PIN.", {
    x: 66,
    y: 136,
    size: 10,
    font,
    color: dark,
  });

  page.drawText("PrintFlow Counter Standee — Print on A4 and laminate for best results", {
    x: 48,
    y: 68,
    size: 9,
    font,
    color: muted,
  });

  const saved = await pdf.save();
  return Buffer.from(saved);
}
