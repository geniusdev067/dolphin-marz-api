import type { VercelRequest, VercelResponse } from "@vercel/node";

export type MarzPaymentStatus = "pending" | "successful" | "failed";
export type MarzPaymentMethod = "mobile_money" | "card";
export type MarzCountry = "UG" | "KE";
export type MarzCurrency = "UGX" | "KES" | "USD";

const MARZ_API_BASE = "https://wallet.wearemarz.com/api/v1";

function getEnvRate(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function getExchangeRates() {
  return {
    ugxPerUsd: getEnvRate("MARZ_UGX_PER_USD", 3700),
    kesPerUsd: getEnvRate("MARZ_KES_PER_USD", 130),
  };
}

export function convertPlanAmount(params: {
  basePrice: number;
  fromCurrency: string;
  targetCurrency: MarzCurrency;
}): { subtotal: number; vat: number; total: number; currency: MarzCurrency } {
  const { ugxPerUsd, kesPerUsd } = getExchangeRates();
  const from = String(params.fromCurrency || "UGX").trim().toUpperCase();
  const to = params.targetCurrency;

  const toUsd = (value: number, cur: string): number => {
    if (cur === "USD") return value;
    if (cur === "KES") return value / kesPerUsd;
    return value / ugxPerUsd;
  };

  const fromUsd = (usd: number, cur: MarzCurrency): number => {
    if (cur === "USD") return usd;
    if (cur === "KES") return usd * kesPerUsd;
    return usd * ugxPerUsd;
  };

  const rawConverted =
    from === to ? params.basePrice : fromUsd(toUsd(params.basePrice, from), to);

  if (to === "USD") {
    const subtotal = Math.max(0, Math.round(rawConverted * 100) / 100);
    const totalRaw = Math.round(subtotal * 1.18 * 100) / 100;
    const total = Math.max(1.0, totalRaw);
    const vat = Math.max(0, Math.round((total - subtotal) * 100) / 100);
    return { subtotal, vat, total, currency: "USD" };
  }

  const subtotal = Math.round(rawConverted);
  const minFloor = to === "KES" ? 10 : 500;
  const total = Math.max(minFloor, Math.round(subtotal * 1.18));
  const vat = Math.max(0, total - subtotal);
  return { subtotal, vat, total, currency: to };
}

export function applyCors(req: VercelRequest, res: VercelResponse): boolean {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || "*";

  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Range, If-Range");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type"
  );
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

export function normalizeKenyaPhone(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input.replace(/[\s-]/g, "");
  if (/^\+254\d{9}$/.test(cleaned)) return cleaned;
  if (/^254\d{9}$/.test(cleaned)) return `+${cleaned}`;
  if (/^0[17]\d{8}$/.test(cleaned)) return `+254${cleaned.slice(1)}`;
  return null;
}

export function normalizePhoneForCountry(
  input: unknown,
  countryHint?: unknown
): { phone: string; country: MarzCountry; currency: MarzCurrency } | null {
  if (typeof input !== "string") return null;
  const cleaned = input.replace(/[\s-]/g, "");
  const hint = typeof countryHint === "string" ? countryHint.trim().toUpperCase() : "";

  if (/^\+?254\d{9}$/.test(cleaned)) {
    const phone = normalizeKenyaPhone(cleaned);
    return phone ? { phone, country: "KE", currency: "KES" } : null;
  }
  if (/^\+?256\d{9}$/.test(cleaned)) {
    const phone = normalizeUgandaPhone(cleaned);
    return phone ? { phone, country: "UG", currency: "UGX" } : null;
  }

  if (hint === "KE") {
    const phone = normalizeKenyaPhone(cleaned);
    return phone ? { phone, country: "KE", currency: "KES" } : null;
  }

  const ugPhone = normalizeUgandaPhone(cleaned);
  return ugPhone ? { phone: ugPhone, country: "UG", currency: "UGX" } : null;
}

export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isSafeReturnUrl(value: unknown, req: VercelRequest): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const isLocal = /^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname);
    if (parsed.protocol === "http:" && !isLocal) return null;

    const envAllowed = (process.env.ALLOWED_RETURN_ORIGINS || process.env.PUBLIC_APP_URL || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean);

    const requestOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim().replace(/\/+$/, "") : "";
    const candidateOrigin = parsed.origin;

    const allowed =
      isLocal ||
      (requestOrigin && candidateOrigin === requestOrigin) ||
      envAllowed.some((entry) => entry === candidateOrigin || (entry.startsWith("https://") && entry === candidateOrigin));

    if (!allowed) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function marzPayload(payload: any): { transaction: any; collection: any } {
  const root = payload?.data?.transaction || payload?.data?.collection ? payload.data : payload;
  return {
    transaction: root?.transaction || {},
    collection: root?.collection || {},
  };
}

export function marzTransactionId(payload: any): string | null {
  const { transaction } = marzPayload(payload);
  return transaction?.uuid || payload?.data?.uuid || payload?.transaction_id || payload?.id || null;
}

export function marzReference(payload: any): string | null {
  const { transaction } = marzPayload(payload);
  return transaction?.reference || payload?.reference || payload?.external_reference || null;
}

export function marzRedirectUrl(payload: any): string | null {
  const candidate =
    payload?.data?.redirect_url ||
    payload?.redirect_url ||
    payload?.data?.collection?.redirect_url ||
    payload?.data?.checkout_url ||
    null;
  return isSafeHttpsUrl(candidate) ? candidate.trim() : null;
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

export function marzCurrency(payload: any): string | null {
  const { transaction, collection } = marzPayload(payload);
  const raw =
    transaction?.currency ||
    collection?.amount?.currency ||
    collection?.currency ||
    payload?.currency ||
    null;
  return typeof raw === "string" && raw.trim() ? raw.trim().toUpperCase() : null;
}

export function marzPhone(payload: any): string | null {
  const { transaction, collection } = marzPayload(payload);
  const raw = transaction?.phone_number || collection?.phone_number || payload?.phone_number || payload?.phone || null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function marzMetadata(payload: any): Record<string, any> {
  const { transaction, collection } = marzPayload(payload);
  const raw = transaction?.metadata ?? collection?.metadata ?? payload?.metadata;
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, any> = {};
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        for (const [k, v] of Object.entries(item)) {
          if (k !== "isPII") out[k] = v;
        }
      }
    }
    return out;
  }
  return typeof raw === "object" ? raw : {};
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

export async function marzVerifyTransaction(primaryId: string, fallbackReference?: string | null) {
  const ids = Array.from(
    new Set([primaryId, fallbackReference].map((v) => String(v || "").trim()).filter(Boolean))
  );
  let lastResult = { ok: false, status: 404, data: {} as any };
  for (const id of ids) {
    const encoded = encodeURIComponent(id);
    const txRes = await marzFetch(`transactions/${encoded}`, { method: "GET" });
    if (txRes.ok) return txRes;
    lastResult = txRes;

    const colRes = await marzFetch(`collect-money/${encoded}`, { method: "GET" });
    if (colRes.ok) return colRes;
    lastResult = colRes;
  }
  return lastResult;
}
