import crypto from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  agentPairings,
  auditLogs,
  orders,
  printerAlerts,
  printers,
  printJobs,
  shops,
} from "@printflow/db";
import { env } from "../config/env.ts";
import { generateOpaqueToken, sha256 } from "../lib/crypto.ts";
import { realtimeBus } from "../lib/realtime.ts";
import { createPresignedDownloadUrl } from "../lib/storage.ts";
import { requireAuth, requireRole } from "../middleware/auth.ts";

const uuidSchema = z.string().uuid();

const createPairingSchema = z.object({
  machineName: z.string().trim().min(2).max(120).optional().default("Pending Shop PC"),
});

const pairAgentSchema = z.object({
  pairingCode: z.string().trim().min(6).max(32),
  machineName: z.string().trim().min(2).max(120),
});

const heartbeatSchema = z.object({
  printers: z
    .array(
      z.object({
        osPrinterName: z.string().trim().min(1).max(160),
        status: z.enum(["ONLINE", "OFFLINE", "PAPER_OUT", "ERROR"]),
        paperStockRemaining: z.number().int().min(0).max(100000).optional(),
        alerts: z
          .array(
            z.object({
              code: z.string().trim().min(2).max(40),
              severity: z.enum(["INFO", "WARNING", "CRITICAL"]).default("WARNING"),
              message: z.string().trim().min(2).max(300),
            }),
          )
          .max(10)
          .optional(),
      }),
    )
    .max(50),
});

const jobStatusSchema = z.object({
  status: z.enum(["SPOOLING", "PRINTED", "ERROR"]),
  errorMessage: z.string().trim().max(500).optional(),
});

interface AgentContext {
  pairingId: string;
  shopId: string;
  machineName: string;
}

declare module "fastify" {
  interface FastifyRequest {
    agent?: AgentContext;
  }
}

export async function agentRoutes(app: FastifyInstance) {
  async function requireAgentAuth(req: FastifyRequest, reply: FastifyReply) {
    const rawKey = req.headers["x-agent-key"];
    const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!apiKey || apiKey.length < 32) {
      return reply.status(401).send({ error: "Missing or invalid X-Agent-Key" });
    }

    const keyHash = sha256(apiKey);
    const [pairing] = await app.db
      .select()
      .from(agentPairings)
      .where(
        and(
          eq(agentPairings.apiKeyHash, keyHash),
          eq(agentPairings.isRevoked, false),
          gt(agentPairings.expiresAt, new Date()),
        ),
      )
      .limit(1);

    if (!pairing) {
      return reply.status(401).send({ error: "Agent key is invalid, expired, or revoked" });
    }

    req.agent = {
      pairingId: pairing.id,
      shopId: pairing.shopId,
      machineName: pairing.machineName,
    };
  }

  // POST /shops/:shopId/agent-pairings — Shopkeeper/Admin mints 10-min single-use pairing code
  app.post(
    "/shops/:shopId/agent-pairings",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId } = req.params as { shopId: string };
      if (!uuidSchema.safeParse(shopId).success) {
        return reply.status(400).send({ error: "Invalid shop ID" });
      }
      const parsed = createPairingSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: "Invalid pairing request" });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) return reply.status(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.status(403).send({ error: "Forbidden: not your shop" });
      }

      const pairingCode = crypto.randomBytes(4).toString("hex").toUpperCase();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      const [row] = await app.db
        .insert(agentPairings)
        .values({
          shopId,
          machineName: parsed.data.machineName,
          pairingCodeHash: sha256(pairingCode),
          expiresAt,
        })
        .returning();

      return reply.status(201).send({
        pairingId: row.id,
        pairingCode,
        expiresAt: row.expiresAt,
      });
    },
  );

  // POST /agent/pair — Windows Print Agent exchanges single-use pairing code for 256-bit API key
  app.post(
    "/agent/pair",
    {
      config: {
        rateLimit: {
          max: env.NODE_ENV === "test" ? 100 : 10,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
      const parsed = pairAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: "Invalid pairing payload" });
      }

      const codeHash = sha256(parsed.data.pairingCode.toUpperCase());

      const result = await app.db.transaction(async (tx) => {
        const [pairing] = await tx
          .select()
          .from(agentPairings)
          .where(
            and(
              eq(agentPairings.pairingCodeHash, codeHash),
              eq(agentPairings.isRevoked, false),
              isNull(agentPairings.apiKeyHash),
              gt(agentPairings.expiresAt, new Date()),
            ),
          )
          .for("update");

        if (!pairing) return null;

        const apiKey = `pfa_${generateOpaqueToken(32)}`;
        const now = new Date();
        const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

        await tx
          .update(agentPairings)
          .set({
            machineName: parsed.data.machineName,
            pairingCodeHash: null,
            apiKeyHash: sha256(apiKey),
            lastSeenAt: now,
            expiresAt: oneYearFromNow,
          })
          .where(eq(agentPairings.id, pairing.id));

        return { pairingId: pairing.id, shopId: pairing.shopId, apiKey };
      });

      if (!result) {
        return reply.status(401).send({ error: "Invalid, expired, or already used pairing code" });
      }

      return reply.status(200).send(result);
    },
  );

  // POST /agent/heartbeat — 15s heartbeat promoting live Windows printers to ONLINE
  app.post("/agent/heartbeat", { preHandler: [requireAgentAuth] }, async (req, reply) => {
    const parsed = heartbeatSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Invalid heartbeat payload" });
    }

    const now = new Date();
    const { pairingId, shopId } = req.agent!;

    await app.db
      .update(agentPairings)
      .set({ lastSeenAt: now })
      .where(eq(agentPairings.id, pairingId));

    let updatedPrinters = 0;
    for (const p of parsed.data.printers) {
      const [existing] = await app.db
        .select()
        .from(printers)
        .where(and(eq(printers.shopId, shopId), eq(printers.osPrinterName, p.osPrinterName)))
        .limit(1);

      if (!existing || existing.status === "DISABLED") continue;

      await app.db
        .update(printers)
        .set({
          status: p.status,
          agentMachineId: pairingId,
          lastHeartbeatAt: now,
          ...(p.paperStockRemaining !== undefined
            ? { paperStockRemaining: p.paperStockRemaining }
            : {}),
          updatedAt: now,
        })
        .where(eq(printers.id, existing.id));
      // Sync WMI / supply alerts (deduplicated) and auto-resolve when printer is healthy
      const incomingAlerts = [...(p.alerts ?? [])];
      if (p.status === "PAPER_OUT" && !incomingAlerts.some((a) => a.code === "PAPER_OUT")) {
        incomingAlerts.push({
          code: "PAPER_OUT",
          severity: "CRITICAL",
          message: `${existing.displayName} is out of paper`,
        });
      } else if (p.status === "ERROR" && !incomingAlerts.some((a) => a.code === "PRINTER_ERROR")) {
        incomingAlerts.push({
          code: "PRINTER_ERROR",
          severity: "CRITICAL",
          message: `${existing.displayName} reported a hardware/spooler error`,
        });
      } else if (
        p.paperStockRemaining !== undefined &&
        p.paperStockRemaining <= 20 &&
        !incomingAlerts.some((a) => a.code === "LOW_PAPER")
      ) {
        incomingAlerts.push({
          code: "LOW_PAPER",
          severity: "WARNING",
          message: `${existing.displayName} has low paper (${p.paperStockRemaining} sheets left)`,
        });
      }

      if (incomingAlerts.length > 0) {
        const activeAlerts = await app.db
          .select({ code: printerAlerts.code })
          .from(printerAlerts)
          .where(
            and(
              eq(printerAlerts.printerId, existing.id),
              eq(printerAlerts.isResolved, false),
            ),
          );
        const activeCodes = new Set(activeAlerts.map((a) => a.code));

        for (const al of incomingAlerts) {
          if (activeCodes.has(al.code)) continue;
          const [createdAlert] = await app.db
            .insert(printerAlerts)
            .values({
              shopId,
              printerId: existing.id,
              severity: al.severity,
              code: al.code,
              message: al.message,
            })
            .returning();

          realtimeBus.emitToShop(shopId, "PRINTER_ALERT", {
            alertId: createdAlert.id,
            printerId: existing.id,
            printerName: existing.displayName,
            code: createdAlert.code,
            severity: createdAlert.severity,
            message: createdAlert.message,
          });
          realtimeBus.emitToAdmin("PRINTER_ALERT", {
            shopId,
            printerId: existing.id,
            code: createdAlert.code,
            severity: createdAlert.severity,
          });
        }
      } else if (p.status === "ONLINE") {
        // Auto-resolve open alerts when printer returns to healthy ONLINE with zero active alerts
        await app.db
          .update(printerAlerts)
          .set({ isResolved: true, resolvedAt: now })
          .where(
            and(
              eq(printerAlerts.printerId, existing.id),
              eq(printerAlerts.isResolved, false),
            ),
          );
      }

      updatedPrinters++;
    }

    return reply.send({ ok: true, updatedPrinters, serverTime: now.toISOString() });
  });

  // GET /agent/jobs/next — Atomically claims 1 DISPATCHED print job via FOR UPDATE SKIP LOCKED
  app.get("/agent/jobs/next", { preHandler: [requireAgentAuth] }, async (req, reply) => {
    const { shopId } = req.agent!;

    const claimed = await app.db.transaction(async (tx) => {
      // Recover any DOWNLOADING job abandoned > 3 minutes (e.g. shop PC power cut before spooling)
      const staleCutoff = new Date(Date.now() - 3 * 60 * 1000);
      await tx.execute(sql`
        WITH recovered AS (
          UPDATE print_jobs pj
          SET status = 'DISPATCHED', agent_ack_at = NULL
          FROM orders o
          WHERE pj.order_id = o.id
            AND o.shop_id = ${shopId}
            AND pj.status = 'DOWNLOADING'
            AND pj.agent_ack_at IS NOT NULL
            AND pj.agent_ack_at <= ${staleCutoff}
          RETURNING pj.order_id
        )
        UPDATE orders
        SET status = 'QUEUED', updated_at = NOW()
        WHERE id IN (SELECT order_id FROM recovered)
          AND status = 'PRINTING'
      `);

      const res = await tx.execute(sql`
        SELECT pj.id AS job_id,
               pj.order_id,
               pj.printer_id,
               pj.attempt_no,
               o.order_code,
               o.daily_token_no,
               o.print_config_json,
               p.os_printer_name,
               d.converted_pdf_s3_key
        FROM print_jobs pj
        INNER JOIN orders o ON o.id = pj.order_id
        INNER JOIN printers p ON p.id = pj.printer_id
        INNER JOIN documents d ON d.id = o.document_id
        WHERE o.shop_id = ${shopId}
          AND pj.status = 'DISPATCHED'
          AND o.status = 'QUEUED'
          AND d.deleted_at IS NULL
          AND d.converted_pdf_s3_key IS NOT NULL
        ORDER BY pj.dispatched_at ASC
        LIMIT 1
        FOR UPDATE OF pj SKIP LOCKED
      `);

      if (res.rows.length === 0) return null;

      const row = res.rows[0] as {
        job_id: string;
        order_id: string;
        printer_id: string;
        attempt_no: number;
        order_code: string;
        daily_token_no: number | null;
        print_config_json: Record<string, unknown>;
        os_printer_name: string;
        converted_pdf_s3_key: string;
      };

      const now = new Date();
      await tx
        .update(printJobs)
        .set({ status: "DOWNLOADING", agentAckAt: now })
        .where(eq(printJobs.id, row.job_id));

      await tx
        .update(orders)
        .set({ status: "PRINTING", updatedAt: now })
        .where(eq(orders.id, row.order_id));

      return row;
    });

    if (!claimed) {
      return reply.send({ job: null });
    }

    const downloadUrl = await createPresignedDownloadUrl(claimed.converted_pdf_s3_key, 120);
    const { _pickupPinEnc, _idempotencyPayloadHash, ...cleanPrintConfig } =
      claimed.print_config_json ?? {};

    return reply.send({
      job: {
        jobId: claimed.job_id,
        orderId: claimed.order_id,
        orderCode: claimed.order_code,
        dailyTokenNo: claimed.daily_token_no,
        attemptNo: claimed.attempt_no,
        osPrinterName: claimed.os_printer_name,
        printConfig: cleanPrintConfig,
        downloadUrl,
        downloadExpiresInSeconds: 120,
      },
    });
  });

  // POST /agent/jobs/:jobId/status — Agent reports SPOOLING, PRINTED (-> READY), or ERROR (-> FAILED)
  app.post("/agent/jobs/:jobId/status", { preHandler: [requireAgentAuth] }, async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!uuidSchema.safeParse(jobId).success) {
      return reply.status(400).send({ error: "Invalid job ID" });
    }
    const parsed = jobStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Invalid job status payload" });
    }

    const { shopId } = req.agent!;

    const result = await app.db.transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(printJobs)
        .where(eq(printJobs.id, jobId))
        .for("update");

      if (!job) return { code: 404 as const, error: "Print job not found" };

      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, job.orderId))
        .for("update");

      if (!order || order.shopId !== shopId) {
        return { code: 403 as const, error: "Forbidden: job does not belong to your shop" };
      }

      if (job.status === "PRINTED" || job.status === "ERROR") {
        return { code: 409 as const, error: `Print job is already finalized (${job.status})` };
      }

      const now = new Date();
      let nextOrderStatus = order.status;

      if (parsed.data.status === "SPOOLING") {
        await tx
          .update(printJobs)
          .set({ status: "SPOOLING" })
          .where(eq(printJobs.id, job.id));
      } else if (parsed.data.status === "PRINTED") {
        await tx
          .update(printJobs)
          .set({ status: "PRINTED", completedAt: now })
          .where(eq(printJobs.id, job.id));
        nextOrderStatus = "READY";
        await tx
          .update(orders)
          .set({ status: "READY", updatedAt: now })
          .where(eq(orders.id, order.id));
      } else if (parsed.data.status === "ERROR") {
        await tx
          .update(printJobs)
          .set({
            status: "ERROR",
            spoolerErrorMsg: parsed.data.errorMessage ?? "Spooler failure",
            completedAt: now,
          })
          .where(eq(printJobs.id, job.id));
        nextOrderStatus = "FAILED";
        await tx
          .update(orders)
          .set({ status: "FAILED", updatedAt: now })
          .where(eq(orders.id, order.id));
      }

      return {
        code: 200 as const,
        jobStatus: parsed.data.status,
        orderStatus: nextOrderStatus,
      };
    });

    if (result.code !== 200) {
      return reply.status(result.code).send({ error: result.error });
    }

    return reply.send({
      ok: true,
      jobStatus: result.jobStatus,
      orderStatus: result.orderStatus,
    });
  });

  // DELETE /shops/:shopId/agent-pairings/:pairingId — Instant revocation of a shop PC agent
  app.delete(
    "/shops/:shopId/agent-pairings/:pairingId",
    { preHandler: [requireAuth, requireRole("SHOPKEEPER", "SUPER_ADMIN")] },
    async (req, reply) => {
      const { shopId, pairingId } = req.params as { shopId: string; pairingId: string };
      if (!uuidSchema.safeParse(shopId).success || !uuidSchema.safeParse(pairingId).success) {
        return reply.status(400).send({ error: "Invalid shop or pairing ID" });
      }

      const [shop] = await app.db.select().from(shops).where(eq(shops.id, shopId)).limit(1);
      if (!shop) return reply.status(404).send({ error: "Shop not found" });
      if (req.auth!.role !== "SUPER_ADMIN" && shop.ownerId !== req.auth!.userId) {
        return reply.status(403).send({ error: "Forbidden: not your shop" });
      }

      const [updated] = await app.db
        .update(agentPairings)
        .set({ isRevoked: true })
        .where(and(eq(agentPairings.id, pairingId), eq(agentPairings.shopId, shopId)))
        .returning();

      if (!updated) return reply.status(404).send({ error: "Agent pairing not found" });

      await app.db.insert(auditLogs).values({
        actorId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: "AGENT_REVOKED",
        targetType: "AGENT_PAIRING",
        targetId: pairingId,
        metadataJson: { shopId, machineName: updated.machineName },
        ipAddress: req.ip,
      });

      return reply.send({ ok: true, revoked: true });
    },
  );
}
