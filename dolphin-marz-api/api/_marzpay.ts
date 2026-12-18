import type { VercelRequest, VercelResponse } from "@vercel/node";

export type MarzPaymentStatus = "pending" | "successful" | "failed";

const MARZ_API_BASE = "https://wallet.wearemarz.com/api/v1";

export function applyCors(req: VercelRequest, res: VercelResponse): boolean {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || "*";

  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return true;
  }
  return false;
}

export function normalizeUgandaPhone(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input.replace(/[\s-]/g, "");
  if (/^\+256\d{9}$/.test(cleaned)) return cleaned;
  if (/^256\d{9}$/.test(cleaned)) return `+${cleaned}`;
  if (/^0\d{9}$/.test(cleaned)) return `+256${cleaned.slice(1)}`;
  return null;
}

export function marzPayload(payload: any): { transaction: any; collection: any } {
  const root = payload?.data?.transaction ? payload.data : payload;
  return {
    transaction: root?.transaction || {},
    collection: root?.collection || {},
  };
}

export function marzTransactionId(payload: any): string | null {
  const { transaction } = marzPayload(payload);
  return transaction?.uuid || payload?.transaction_id || payload?.id || null;
}

export function marzReference(payload: any): string | null {
  const { transaction } = marzPayload(payload);
  return transaction?.reference || payload?.reference || payload?.external_reference || null;
}

export function marzStatus(payload: any): MarzPaymentStatus {
  const { transaction } = marzPayload(payload);
  const status = String(transaction?.status || payload?.status || "").toLowerCase();
  if (["completed", "success", "successful", "paid"].includes(status)) return "successful";
  if (["failed", "failure", "cancelled", "canceled", "rejected", "expired"].includes(status)) return "failed";
  return "pending";
}

export function marzAmount(payload: any): number | null {
  const { transaction, collection } = marzPayload(payload);
  const raw =
    transaction?.amount ??
    collection?.amount?.raw ??
    collection?.amount ??
    payload?.amount ??
    null;
  const num = Number(raw);
  return raw !== null && Number.isFinite(num) && num > 0 ? num : null;
}

export function marzPhone(payload: any): string | null {
  const { transaction, collection } = marzPayload(payload);
  const raw = transaction?.phone_number || collection?.phone_number || payload?.phone_number || payload?.phone || null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function marzMetadata(payload: any): Record<string, any> {
  const { transaction, collection } = marzPayload(payload);
  const meta = transaction?.metadata || collection?.metadata || payload?.metadata;
  return meta && typeof meta === "object" ? meta : {};
}

export function marzErrorMessage(payload: any): string {
  const value = payload?.message || payload?.error?.message || payload?.error || payload?.data?.message || "";
  return typeof value === "string" && value ? value : "MarzPay rejected the payment request.";
}

function getMarzAuthHeader(): string {
  const apiKey = (process.env.MARZ_API_KEY || "").trim();
  const apiSecret = (process.env.MARZ_API_SECRET || "").trim();

  if (!apiKey) {
    throw new Error("MARZ_API_KEY is not configured in Vercel environment variables.");
  }

  if (apiKey.startsWith("Basic ") || apiKey.startsWith("Bearer ")) {
    return apiKey;
  }

  if (apiSecret) {
    return "Basic " + Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
  }

  if (apiKey.includes(":")) {
    return "Basic " + Buffer.from(apiKey).toString("base64");
  }

  return `Basic ${apiKey}`;
}

export async function marzFetch(path: string, options: RequestInit = {}) {
  const authHeader = getMarzAuthHeader();
  const response = await fetch(`${MARZ_API_BASE}/${path.replace(/^\/+/, "")}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });

  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}
