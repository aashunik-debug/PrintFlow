import { z } from "zod";

export const printConfigSchema = z.object({
  colorMode: z.enum(["BW", "COLOR"]),
  duplex: z.boolean(),
  copies: z.number().int().min(1).max(500),
  paperSize: z.enum(["A4", "A3", "A2", "A1"]).default("A4"),
  pageRange: z.string().trim().min(1).max(80).default("ALL"),
});

export type PrintConfig = z.infer<typeof printConfigSchema>;

export interface PrinterCapabilities {
  paperSizes: string[];
  supportsColor: boolean;
  supportsDuplex: boolean;
  ppm?: number;
}

export interface PrinterPricing {
  bwSinglePaise: number;
  bwDuplexPaise?: number;
  colorSinglePaise?: number;
  colorDuplexPaise?: number;
}

export interface PriceCalculation {
  selectedPages: number;
  sheetsPerCopy: number;
  totalPagesPrinted: number;
  totalSheets: number;
  unitPricePaise: number;
  totalPaise: number;
  commissionBps: number;
  platformFeePaise: number;
  shopNetPaise: number;
}

export function parsePageRange(pageRange: string, maxPages: number): number[] {
  const trimmed = pageRange.trim().toUpperCase();
  if (trimmed === "ALL") {
    return Array.from({ length: maxPages }, (_, idx) => idx + 1);
  }
  const pages = new Set<number>();
  const segments = trimmed.split(",");
  if (segments.length > 50) {
    throw new Error("Page range has too many segments");
  }
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) throw new Error("Empty segment in page range");
    const singleMatch = /^(\d+)$/.exec(seg);
    if (singleMatch) {
      const p = Number(singleMatch[1]);
      if (!Number.isInteger(p) || p < 1 || p > maxPages) {
        throw new Error(`Page ${p} is out of document bounds (1-${maxPages})`);
      }
      pages.add(p);
      continue;
    }
    const rangeMatch = /^(\d+)-(\d+)$/.exec(seg);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end > maxPages ||
        start > end
      ) {
        throw new Error(`Invalid page range "${seg}" for ${maxPages}-page document`);
      }
      for (let p = start; p <= end; p++) {
        pages.add(p);
      }
      continue;
    }
    throw new Error(`Invalid page range syntax: "${seg}"`);
  }
  if (pages.size === 0) {
    throw new Error("Page range must select at least 1 page");
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function calculateOrderPrice(params: {
  docPageCount: number;
  config: PrintConfig;
  capabilities: PrinterCapabilities;
  pricing: PrinterPricing;
  commissionBps: number;
}): PriceCalculation {
  const { docPageCount, config, capabilities, pricing, commissionBps } = params;

  if (!Number.isInteger(docPageCount) || docPageCount < 1) {
    throw new Error("Document page count must be at least 1");
  }
  if (!capabilities.paperSizes.includes(config.paperSize)) {
    throw new Error(`Selected printer does not support ${config.paperSize} paper`);
  }
  if (config.colorMode === "COLOR" && !capabilities.supportsColor) {
    throw new Error("Selected printer does not support color printing");
  }
  if (config.duplex && !capabilities.supportsDuplex) {
    throw new Error("Selected printer does not support duplex printing");
  }

  let unitPricePaise: number | undefined;
  if (config.colorMode === "BW" && !config.duplex) {
    unitPricePaise = pricing.bwSinglePaise;
  } else if (config.colorMode === "BW" && config.duplex) {
    unitPricePaise = pricing.bwDuplexPaise;
  } else if (config.colorMode === "COLOR" && !config.duplex) {
    unitPricePaise = pricing.colorSinglePaise;
  } else {
    unitPricePaise = pricing.colorDuplexPaise;
  }

  if (!unitPricePaise || !Number.isInteger(unitPricePaise) || unitPricePaise <= 0) {
    throw new Error("Printer pricing is not configured for the selected print options");
  }

  const selectedPageNumbers = parsePageRange(config.pageRange, docPageCount);
  const selectedPages = selectedPageNumbers.length;
  const sheetsPerCopy = config.duplex ? Math.ceil(selectedPages / 2) : selectedPages;
  const totalPagesPrinted = selectedPages * config.copies;
  const totalSheets = sheetsPerCopy * config.copies;
  const totalPaise = unitPricePaise * totalPagesPrinted;

  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0 || totalPaise > 50_000_000) {
    throw new Error("Computed order total is outside allowed bounds");
  }

  const platformFeePaise = Math.round((totalPaise * commissionBps) / 10_000);
  const shopNetPaise = totalPaise - platformFeePaise;

  return {
    selectedPages,
    sheetsPerCopy,
    totalPagesPrinted,
    totalSheets,
    unitPricePaise,
    totalPaise,
    commissionBps,
    platformFeePaise,
    shopNetPaise,
  };
}
