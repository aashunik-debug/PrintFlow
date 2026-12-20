import { z } from "zod";

export const printConfigSchema = z.object({
  colorMode: z.enum(["BW", "COLOR"]),
  duplex: z.boolean(),
  copies: z.number().int().min(1).max(500),
  paperSize: z.enum(["A4", "A3", "A2", "A1"]).default("A4"),
  orientation: z.enum(["PORTRAIT", "LANDSCAPE"]).default("PORTRAIT"),
  pagesPerSheet: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(1),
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
  paperSizeMultipliers?: Partial<Record<"A4" | "A3" | "A2" | "A1", number>>;
}

export interface PriceCalculation {
  selectedPages: number;
  pagesPerSheet: 1 | 2 | 4;
  orientation: "PORTRAIT" | "LANDSCAPE";
  paperSize: "A4" | "A3" | "A2" | "A1";
  paperSizeMultiplier: number;
  impressionSidesPerCopy: number;
  sheetsPerCopy: number;
  totalPagesPrinted: number;
  totalSheets: number;
  unitPricePaise: number;
  totalPaise: number;
  commissionBps: number;
  platformFeePaise: number;
  shopNetPaise: number;
}

const DEFAULT_PAPER_SIZE_MULTIPLIERS: Record<"A4" | "A3" | "A2" | "A1", number> = {
  A4: 1,
  A3: 2,
  A2: 4,
  A1: 8,
};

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
  const orientation = config.orientation ?? "PORTRAIT";
  const pagesPerSheet = config.pagesPerSheet ?? 1;
  const paperSize = config.paperSize ?? "A4";

  if (!Number.isInteger(docPageCount) || docPageCount < 1) {
    throw new Error("Document page count must be at least 1");
  }
  if (!capabilities.paperSizes.includes(paperSize)) {
    throw new Error(`Selected printer does not support ${paperSize} paper`);
  }
  if (config.colorMode === "COLOR" && !capabilities.supportsColor) {
    throw new Error("Selected printer does not support color printing");
  }
  if (config.duplex && !capabilities.supportsDuplex) {
    throw new Error("Selected printer does not support duplex printing");
  }

  let baseUnitPricePaise: number | undefined;
  if (config.colorMode === "BW" && !config.duplex) {
    baseUnitPricePaise = pricing.bwSinglePaise;
  } else if (config.colorMode === "BW" && config.duplex) {
    baseUnitPricePaise = pricing.bwDuplexPaise;
  } else if (config.colorMode === "COLOR" && !config.duplex) {
    baseUnitPricePaise = pricing.colorSinglePaise;
  } else {
    baseUnitPricePaise = pricing.colorDuplexPaise;
  }

  if (!baseUnitPricePaise || !Number.isInteger(baseUnitPricePaise) || baseUnitPricePaise <= 0) {
    throw new Error("Printer pricing is not configured for the selected print options");
  }

  const rawMult =
    pricing.paperSizeMultipliers?.[paperSize] ?? DEFAULT_PAPER_SIZE_MULTIPLIERS[paperSize];
  const paperSizeMultiplier =
    typeof rawMult === "number" && Number.isFinite(rawMult) && rawMult >= 1 && rawMult <= 20
      ? rawMult
      : DEFAULT_PAPER_SIZE_MULTIPLIERS[paperSize];

  const unitPricePaise = Math.round(baseUnitPricePaise * paperSizeMultiplier);

  const selectedPageNumbers = parsePageRange(config.pageRange, docPageCount);
  const selectedPages = selectedPageNumbers.length;
  const impressionSidesPerCopy = Math.ceil(selectedPages / pagesPerSheet);
  const sheetsPerCopy = config.duplex
    ? Math.ceil(impressionSidesPerCopy / 2)
    : impressionSidesPerCopy;
  const totalPagesPrinted = impressionSidesPerCopy * config.copies;
  const totalSheets = sheetsPerCopy * config.copies;
  const totalPaise = unitPricePaise * totalPagesPrinted;

  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0 || totalPaise > 50_000_000) {
    throw new Error("Computed order total is outside allowed bounds");
  }

  const platformFeePaise = Math.round((totalPaise * commissionBps) / 10_000);
  const shopNetPaise = totalPaise - platformFeePaise;

  return {
    selectedPages,
    pagesPerSheet,
    orientation,
    paperSize,
    paperSizeMultiplier,
    impressionSidesPerCopy,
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
