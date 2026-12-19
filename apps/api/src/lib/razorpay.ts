import crypto from "node:crypto";
import { env, hasRazorpayConfig } from "../config/env.ts";

if (env.NODE_ENV === "production" && !hasRazorpayConfig) {
  throw new Error(
    "FATAL: Razorpay credentials (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET) are required in production.",
  );
}

const GATEWAY_TIMEOUT_MS = 10_000;

function getKeySecret(): string {
  if (hasRazorpayConfig) return env.RAZORPAY_KEY_SECRET;
  return crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update("dev-razorpay-key-secret")
    .digest("hex");
}

function getWebhookSecret(): string {
  if (hasRazorpayConfig) return env.RAZORPAY_WEBHOOK_SECRET;
  return crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update("dev-razorpay-webhook-secret")
    .digest("hex");
}

export function getPublicRazorpayKeyId(): string {
  return hasRazorpayConfig ? env.RAZORPAY_KEY_ID : "rzp_test_local_dev";
}

function timingSafeHexEqual(expectedHex: string, providedHex: string): boolean {
  if (!expectedHex || !providedHex) return false;
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(providedHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function computeCheckoutSignature(gatewayOrderId: string, gatewayPaymentId: string): string {
  return crypto
    .createHmac("sha256", getKeySecret())
    .update(`${gatewayOrderId}|${gatewayPaymentId}`)
    .digest("hex");
}

export function verifyCheckoutSignature(params: {
  gatewayOrderId: string;
  gatewayPaymentId: string;
  signature: string;
}): boolean {
  const expected = computeCheckoutSignature(params.gatewayOrderId, params.gatewayPaymentId);
  return timingSafeHexEqual(expected, params.signature);
}

export function computeWebhookSignature(rawBody: Buffer | string): string {
  return crypto.createHmac("sha256", getWebhookSecret()).update(rawBody).digest("hex");
}

export function verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
  const expected = computeWebhookSignature(rawBody);
  return timingSafeHexEqual(expected, signature);
}

export interface GatewayPaymentRecord {
  id: string;
  order_id: string;
  amount: number;
  status: "created" | "authorized" | "captured" | "failed" | "refunded";
  method: string;
}

const mockOrderPayments = new Map<string, GatewayPaymentRecord[]>();

export function registerMockGatewayPayment(record: GatewayPaymentRecord): void {
  if (hasRazorpayConfig) return;
  const existing = mockOrderPayments.get(record.order_id) ?? [];
  existing.push(record);
  mockOrderPayments.set(record.order_id, existing);
}

function razorpayAuthHeader(): string {
  return "Basic " + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
}

export async function createGatewayOrder(params: {
  amountPaise: number;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<{ id: string; amount: number; currency: string }> {
  if (!hasRazorpayConfig) {
    const id = `order_dev_${crypto.randomBytes(10).toString("hex")}`;
    mockOrderPayments.set(id, []);
    return { id, amount: params.amountPaise, currency: "INR" };
  }

  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: razorpayAuthHeader(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: params.amountPaise,
      currency: "INR",
      receipt: params.receipt,
      notes: params.notes ?? {},
    }),
    signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Razorpay order creation failed (${res.status}): ${body}`);
  }
  return (await res.json()) as { id: string; amount: number; currency: string };
}

export async function fetchGatewayOrderPayments(
  gatewayOrderId: string,
): Promise<GatewayPaymentRecord[]> {
  if (!hasRazorpayConfig) {
    return mockOrderPayments.get(gatewayOrderId) ?? [];
  }

  const res = await fetch(
    `https://api.razorpay.com/v1/orders/${encodeURIComponent(gatewayOrderId)}/payments`,
    {
      method: "GET",
      headers: { Authorization: razorpayAuthHeader() },
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Razorpay fetch payments failed (${res.status}): ${body}`);
  }
  const data = (await res.json()) as { items?: GatewayPaymentRecord[] };
  return data.items ?? [];
}

export async function createGatewayRefund(params: {
  gatewayPaymentId: string;
  amountPaise: number;
  reason: string;
}): Promise<{ id: string; status: string }> {
  if (!hasRazorpayConfig) {
    return {
      id: `rfnd_dev_${crypto.randomBytes(10).toString("hex")}`,
      status: "processed",
    };
  }

  const res = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.gatewayPaymentId)}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: razorpayAuthHeader(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: params.amountPaise,
        notes: { reason: params.reason },
      }),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Razorpay refund failed (${res.status}): ${body}`);
  }
  return (await res.json()) as { id: string; status: string };
}
