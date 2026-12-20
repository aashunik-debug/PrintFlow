import { and, eq, inArray } from "drizzle-orm";
import { orders, printers, type createDb } from "@printflow/db";

export interface PrinterEta {
  printerId: string;
  ppm: number;
  jobsAhead: number;
  pagesAhead: number;
  estimatedWaitMinutes: number;
  estimatedReadyAt: string;
  busynessLabel: "FAST" | "MODERATE" | "BUSY";
}

export async function computePrinterEta(
  db: ReturnType<typeof createDb>["db"],
  printerId: string,
  additionalSheets = 0,
): Promise<PrinterEta> {
  const [printer] = await db
    .select({ capabilitiesJson: printers.capabilitiesJson })
    .from(printers)
    .where(eq(printers.id, printerId))
    .limit(1);

  const caps = (printer?.capabilitiesJson ?? {}) as { ppm?: unknown };
  const rawPpm = typeof caps.ppm === "number" && Number.isFinite(caps.ppm) ? caps.ppm : 20;
  const ppm = Math.max(1, Math.min(200, Math.round(rawPpm)));

  const activeOrders = await db
    .select({ priceBreakdownJson: orders.priceBreakdownJson })
    .from(orders)
    .where(
      and(
        eq(orders.printerId, printerId),
        inArray(orders.status, ["PAID", "QUEUED", "PRINTING"]),
      ),
    );

  let pagesAhead = 0;
  for (const row of activeOrders) {
    const bd = (row.priceBreakdownJson ?? {}) as {
      totalSheets?: number;
      totalPagesPrinted?: number;
    };
    const sheets =
      typeof bd.totalSheets === "number" && bd.totalSheets > 0
        ? bd.totalSheets
        : typeof bd.totalPagesPrinted === "number" && bd.totalPagesPrinted > 0
          ? bd.totalPagesPrinted
          : 1;
    pagesAhead += sheets;
  }

  const jobsAhead = activeOrders.length;
  const totalSheets = pagesAhead + Math.max(0, additionalSheets);
  const printMinutes = Math.ceil(totalSheets / ppm);
  const handlingBuffer = jobsAhead > 0 ? 1 : 0;
  const estimatedWaitMinutes = Math.max(1, printMinutes + handlingBuffer);
  const estimatedReadyAt = new Date(Date.now() + estimatedWaitMinutes * 60_000).toISOString();

  const busynessLabel: PrinterEta["busynessLabel"] =
    estimatedWaitMinutes <= 5 ? "FAST" : estimatedWaitMinutes <= 15 ? "MODERATE" : "BUSY";

  return {
    printerId,
    ppm,
    jobsAhead,
    pagesAhead,
    estimatedWaitMinutes,
    estimatedReadyAt,
    busynessLabel,
  };
}
