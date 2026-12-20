import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { notifications, type createDb } from "@printflow/db";
import type { AuthContext } from "./crypto.ts";

export interface RealtimeEvent {
  id: string;
  event: string;
  data: Record<string, unknown>;
  timestamp: string;
}

interface SseTicketRecord {
  auth: AuthContext;
  expiresAtMs: number;
}

interface ActiveStreamRecord {
  userId: string;
  res: ServerResponse;
  cleanup: () => void;
}

const SSE_TICKET_TTL_MS = 60_000;
const MAX_PENDING_TICKETS = 5_000;
export const MAX_STREAMS_PER_USER = 5;
const SAFE_EVENT_NAME = /^[A-Za-z0-9_:-]{1,64}$/;

function sanitizeEventName(name: string): string {
  return SAFE_EVENT_NAME.test(name) ? name : "message";
}

class RealtimeBus {
  private emitter = new EventEmitter();
  private tickets = new Map<string, SseTicketRecord>();
  private activeStreams = new Map<ServerResponse, ActiveStreamRecord>();
  private userStreamCounts = new Map<string, number>();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  private publish(channel: string, event: string, data: Record<string, unknown>): RealtimeEvent {
    const payload: RealtimeEvent = {
      id: crypto.randomUUID(),
      event: sanitizeEventName(event),
      data,
      timestamp: new Date().toISOString(),
    };
    this.emitter.emit(channel, payload);
    return payload;
  }

  emitToUser(userId: string, event: string, data: Record<string, unknown>): RealtimeEvent {
    return this.publish(`user:${userId}`, event, data);
  }

  emitToShop(shopId: string, event: string, data: Record<string, unknown>): RealtimeEvent {
    return this.publish(`shop:${shopId}`, event, data);
  }

  emitToAdmin(event: string, data: Record<string, unknown>): RealtimeEvent {
    return this.publish("admin:global", event, data);
  }

  subscribe(channels: string[], listener: (ev: RealtimeEvent) => void): () => void {
    const unique = Array.from(new Set(channels));
    for (const ch of unique) {
      this.emitter.on(ch, listener);
    }
    return () => {
      for (const ch of unique) {
        this.emitter.off(ch, listener);
      }
    };
  }

  mintSseTicket(auth: AuthContext): { ticket: string; expiresInSeconds: number } {
    this.pruneExpiredTickets();
    if (this.tickets.size >= MAX_PENDING_TICKETS) {
      const oldestKey = this.tickets.keys().next().value;
      if (oldestKey) this.tickets.delete(oldestKey);
    }
    const ticket = crypto.randomBytes(32).toString("base64url");
    this.tickets.set(ticket, {
      auth,
      expiresAtMs: Date.now() + SSE_TICKET_TTL_MS,
    });
    return { ticket, expiresInSeconds: Math.floor(SSE_TICKET_TTL_MS / 1000) };
  }

  consumeSseTicket(ticket: string): AuthContext | null {
    this.pruneExpiredTickets();
    const rec = this.tickets.get(ticket);
    if (!rec) return null;
    // Strictly single-use to prevent replay
    this.tickets.delete(ticket);
    if (rec.expiresAtMs <= Date.now()) return null;
    return rec.auth;
  }

  getUserStreamCount(userId: string): number {
    return this.userStreamCounts.get(userId) ?? 0;
  }

  canOpenStream(userId: string): boolean {
    return this.getUserStreamCount(userId) < MAX_STREAMS_PER_USER;
  }

  registerStream(userId: string, res: ServerResponse, cleanup: () => void): void {
    this.activeStreams.set(res, { userId, res, cleanup });
    this.userStreamCounts.set(userId, this.getUserStreamCount(userId) + 1);
  }

  unregisterStream(res: ServerResponse): void {
    const rec = this.activeStreams.get(res);
    if (!rec) return;
    this.activeStreams.delete(res);
    const nextCount = this.getUserStreamCount(rec.userId) - 1;
    if (nextCount <= 0) {
      this.userStreamCounts.delete(rec.userId);
    } else {
      this.userStreamCounts.set(rec.userId, nextCount);
    }
  }

  disconnectUser(userId: string, reason = "Session revoked"): number {
    let closed = 0;
    for (const rec of Array.from(this.activeStreams.values())) {
      if (rec.userId !== userId) continue;
      try {
        if (!rec.res.writableEnded && !rec.res.destroyed) {
          rec.res.write(
            `event: session_revoked\ndata: ${JSON.stringify({ reason, timestamp: new Date().toISOString() })}\n\n`,
          );
        }
        rec.res.end();
      } catch {
        // Ignore already-closed sockets
      }
      rec.cleanup();
      closed++;
    }
    return closed;
  }

  closeAllStreams(): void {
    for (const rec of Array.from(this.activeStreams.values())) {
      try {
        rec.res.end();
      } catch {
        // Ignore already-closed sockets
      }
      rec.cleanup();
    }
    this.activeStreams.clear();
    this.userStreamCounts.clear();
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [key, rec] of this.tickets.entries()) {
      if (rec.expiresAtMs <= now) {
        this.tickets.delete(key);
      }
    }
  }
}

export const realtimeBus = new RealtimeBus();

export async function publishNotification(
  db: ReturnType<typeof createDb>["db"],
  params: {
    userId: string;
    type: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
  },
) {
  const [created] = await db
    .insert(notifications)
    .values({
      userId: params.userId,
      type: params.type,
      title: params.title,
      body: params.body,
      dataJson: params.data ?? {},
    })
    .returning();

  realtimeBus.emitToUser(params.userId, "NOTIFICATION", {
    id: created.id,
    type: created.type,
    title: created.title,
    body: created.body,
    data: created.dataJson,
    isRead: created.isRead,
    createdAt: created.createdAt,
  });

  return created;
}
