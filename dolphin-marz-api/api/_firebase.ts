import { createSign, createVerify, timingSafeEqual } from "crypto";

const DEFAULT_PROJECT_ID = "dolphin-cinema-a6f1a";
const GOOGLE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface VerifiedFirebaseUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export interface ServiceAccountConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface PlanRecord {
  key: string;
  name: string;
  price: number;
  currency: string;
  durationDays: number;
  active: boolean;
}

let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null = null;
let cachedToken: { accessToken: string; expiresAt: number; cacheKey: string } | null = null;

export function getFirebaseProjectId(): string {
  const fromEnv = (process.env.FIREBASE_PROJECT_ID || "").trim();
  if (fromEnv) return fromEnv;
  const sa = parseServiceAccount();
  return sa?.projectId || DEFAULT_PROJECT_ID;
}

export function parseServiceAccount(): ServiceAccountConfig | null {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      const clientEmail = String(parsed.client_email || "").trim();
      const privateKey = String(parsed.private_key || "").replace(/\\n/g, "\n").trim();
      const projectId = String(parsed.project_id || process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
      if (clientEmail && privateKey) {
        return { projectId, clientEmail, privateKey };
      }
    } catch {
      return null;
    }
  }

  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || "").trim();
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
  const projectId = (process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  if (clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey };
  }

  return null;
}

export function isServerFirestoreConfigured(): boolean {
  return parseServiceAccount() !== null;
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padding), "base64");
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getGoogleCerts(): Promise<Record<string, string>> {
  if (cachedCerts && Date.now() < cachedCerts.expiresAt) {
    return cachedCerts.certs;
  }

  const res = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error("Unable to fetch Firebase public signing certificates.");
  }
  const certs = (await res.json()) as Record<string, string>;
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Math.min(86400, Number(maxAgeMatch[1]))) : 3600;
  cachedCerts = { certs, expiresAt: Date.now() + (maxAgeSec - 30) * 1000 };
  return certs;
}

export async function verifyFirebaseIdToken(authHeader: unknown): Promise<VerifiedFirebaseUser> {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    throw new Error("Sign in required.");
  }

  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid authentication token.");
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(base64UrlDecode(headerB64).toString("utf8"));
  const payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf8"));

  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new Error("Invalid token header.");
  }

  const certs = await getGoogleCerts();
  const cert = certs[header.kid];
  if (!cert) {
    throw new Error("Token signing key not recognized.");
  }

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const valid = verifier.verify(cert, base64UrlDecode(signatureB64));
  if (!valid) {
    throw new Error("Invalid token signature.");
  }

  const projectId = getFirebaseProjectId();
  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId) {
    throw new Error("Token audience mismatch.");
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error("Token issuer mismatch.");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("Token missing user ID.");
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new Error("Session expired. Please sign in again.");
  }
  if (typeof payload.iat !== "number" || payload.iat > nowSec + 300) {
    throw new Error("Invalid token issued-at time.");
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
    emailVerified: Boolean(payload.email_verified),
  };
}

export function safeSecretCompare(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function getAccessToken(sa: ServiceAccountConfig): Promise<string> {
  const cacheKey = `${sa.projectId}:${sa.clientEmail}`;
  if (cachedToken && cachedToken.cacheKey === cacheKey && Date.now() < cachedToken.expiresAt) {
    return cachedToken.accessToken;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.clientEmail,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: GOOGLE_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.privateKey));
  const assertion = `${header}.${claim}.${signature}`;

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || "Failed to authenticate with Firebase Admin service account.");
  }

  const expiresIn = Math.max(60, Number(data.expires_in || 3600));
  cachedToken = {
    accessToken: data.access_token,
    expiresAt: Date.now() + (expiresIn - 60) * 1000,
    cacheKey,
  };
  return data.access_token;
}

function encodeValue(value: any): any {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    if (Number.isInteger(value)) return { integerValue: String(value) };
    return { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (typeof value === "object") {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) fields[k] = encodeValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(field: any): any {
  if (!field || typeof field !== "object") return null;
  if ("nullValue" in field) return null;
  if ("booleanValue" in field) return field.booleanValue;
  if ("integerValue" in field) return Number(field.integerValue);
  if ("doubleValue" in field) return Number(field.doubleValue);
  if ("stringValue" in field) return field.stringValue;
  if ("timestampValue" in field) return field.timestampValue;
  if ("arrayValue" in field) {
    return Array.isArray(field.arrayValue?.values)
      ? field.arrayValue.values.map(decodeValue)
      : [];
  }
  if ("mapValue" in field) {
    const out: Record<string, any> = {};
    const fields = field.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeValue(v);
    }
    return out;
  }
  return null;
}

function decodeDoc(docJson: any): Record<string, any> | null {
  if (!docJson || !docJson.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    out[k] = decodeValue(v);
  }
  const name = typeof docJson.name === "string" ? docJson.name : "";
  const id = name.split("/").pop() || "";
  return { id, ...out };
}

function firestoreDocUrl(projectId: string, collectionName: string, docId: string): string {
  const safeCollection = encodeURIComponent(collectionName);
  const safeDocId = encodeURIComponent(docId);
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${safeCollection}/${safeDocId}`;
}

export async function firestoreGetDoc(
  collectionName: string,
  docId: string,
  options?: { requireAdmin?: boolean }
): Promise<Record<string, any> | null> {
  const sa = parseServiceAccount();
  if (options?.requireAdmin && !sa) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured in Vercel environment variables.");
  }
  const projectId = sa?.projectId || getFirebaseProjectId();
  const headers: Record<string, string> = {};
  if (sa) {
    headers.Authorization = `Bearer ${await getAccessToken(sa)}`;
  }

  const res = await fetch(firestoreDocUrl(projectId, collectionName, docId), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(10000),
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as any)?.error?.message || `Firestore read failed (${res.status}).`);
  }
  return decodeDoc(await res.json());
}

export async function firestorePatchDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>
): Promise<void> {
  const sa = parseServiceAccount();
  if (!sa) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured in Vercel environment variables.");
  }
  const accessToken = await getAccessToken(sa);
  const cleanEntries = Object.entries(data).filter(([, v]) => v !== undefined);
  const fields: Record<string, any> = {};
  const params = new URLSearchParams();
  for (const [k, v] of cleanEntries) {
    fields[k] = encodeValue(v);
    params.append("updateMask.fieldPaths", k);
  }

  const url = `${firestoreDocUrl(sa.projectId, collectionName, docId)}?${params.toString()}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ fields }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as any)?.error?.message || `Firestore write failed (${res.status}).`);
  }
}

export async function fetchPlanByKey(planKey: string): Promise<PlanRecord | null> {
  const cleanKey = planKey.trim().toLowerCase();
  if (!cleanKey) return null;

  const sa = parseServiceAccount();
  const projectId = sa?.projectId || getFirebaseProjectId();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (sa) {
    headers.Authorization = `Bearer ${await getAccessToken(sa)}`;
  }

  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "subscription_plans" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "key" },
              op: "EQUAL",
              value: { stringValue: cleanKey },
            },
          },
          limit: 5,
        },
      }),
      signal: AbortSignal.timeout(10000),
    }
  );

  if (!res.ok) {
    throw new Error("Could not load subscription plan from Firestore.");
  }

  const rows = (await res.json().catch(() => [])) as any[];
  const plans = rows
    .map((r) => decodeDoc(r?.document))
    .filter((d): d is Record<string, any> => Boolean(d));

  const match = plans.find((p) => p.active !== false) || plans[0];
  if (!match) return null;

  return {
    key: String(match.key || cleanKey).trim().toLowerCase(),
    name: String(match.name || cleanKey),
    price: Number(match.price || 0),
    currency: String(match.currency || "UGX"),
    durationDays: Math.max(1, Number(match.duration_days || 30)),
    active: match.active !== false,
  };
}

export async function activateVerifiedPayment(params: {
  reference: string;
  transactionId?: string | null;
  paidAmount: number | null;
  currency?: string | null;
  paymentMethod?: string | null;
  phone?: string | null;
  paymentDoc: Record<string, any> | null;
  fallbackPlan?: string | null;
  fallbackUserId?: string | null;
  fallbackEmail?: string | null;
}): Promise<{ activated: boolean; plan: string; endDate: string; alreadyActive: boolean }> {
  const { reference, transactionId, paidAmount, phone, paymentDoc } = params;

  const userId = String(paymentDoc?.user_id || params.fallbackUserId || "").trim();
  const planKey = String(paymentDoc?.plan || params.fallbackPlan || "").trim().toLowerCase();
  const email = String(paymentDoc?.email || params.fallbackEmail || "").trim() || null;
  const paymentMethod = String(paymentDoc?.payment_method || params.paymentMethod || "mobile_money")
    .trim()
    .toLowerCase();

  if (!userId || !planKey || planKey === "free") {
    throw new Error("Verified payment is missing user or plan details.");
  }

  // Idempotency: if subscription for this exact reference is already active for this user, don't reset dates.
  const existingSub = await firestoreGetDoc("subscriptions", reference, { requireAdmin: true });
  if (
    existingSub &&
    String(existingSub.status || "").toLowerCase() === "active" &&
    String(existingSub.user_id || existingSub.userId || "") === userId
  ) {
    return {
      activated: true,
      alreadyActive: true,
      plan: String(existingSub.plan || planKey),
      endDate: String(existingSub.endDate || existingSub.current_period_end || ""),
    };
  }

  const plan = await fetchPlanByKey(planKey);
  const currency = String(paymentDoc?.currency || params.currency || plan?.currency || "UGX")
    .trim()
    .toUpperCase();
  const isUsd = currency === "USD";
  const roundAmt = (n: number) => (isUsd ? Math.round(n * 100) / 100 : Math.round(n));

  const expectedAmount =
    Number(paymentDoc?.amount || 0) > 0
      ? roundAmt(Number(paymentDoc!.amount))
      : plan && plan.price > 0 && String(plan.currency || "UGX").toUpperCase() === currency
        ? roundAmt(plan.price * 1.18)
        : 0;

  if (expectedAmount > 0 && paidAmount !== null && Number.isFinite(paidAmount)) {
    const tolerance = isUsd ? 0.01 : 1;
    if (paidAmount < expectedAmount - tolerance) {
      throw new Error("Paid amount is less than the required plan price.");
    }
  }

  const durationDays = Math.max(
    1,
    Number(paymentDoc?.duration_days || plan?.durationDays || 30)
  );
  const now = new Date();
  const startDate = now.toISOString();
  const endDate = new Date(now.getTime() + durationDays * 86400_000).toISOString();
  const finalAmount =
    expectedAmount || (paidAmount && Number.isFinite(paidAmount) ? roundAmt(paidAmount) : 0);
  const finalPhone = String(phone || paymentDoc?.phone || "").trim();

  await firestorePatchDoc("payments", reference, {
    id: reference,
    user_id: userId,
    ...(email ? { email } : {}),
    plan: planKey,
    amount: finalAmount,
    currency,
    payment_method: paymentMethod,
    duration_days: durationDays,
    ...(finalPhone ? { phone: finalPhone } : {}),
    reference,
    ...(transactionId ? { marzpay_transaction_id: transactionId } : {}),
    status: "successful",
    verified_at: startDate,
    updated_at: startDate,
    ...(paymentDoc?.created_at ? {} : { created_at: startDate }),
  });

  await firestorePatchDoc("subscriptions", reference, {
    id: reference,
    userId,
    user_id: userId,
    ...(email ? { email } : {}),
    plan: planKey,
    amount: finalAmount,
    currency,
    payment_method: paymentMethod,
    ...(finalPhone ? { phone: finalPhone } : {}),
    reference,
    status: "active",
    trial_used: false,
    trial_used_at: null,
    verified_by: "server",
    startDate,
    endDate,
    current_period_start: startDate,
    current_period_end: endDate,
    created_at: startDate,
    updated_at: startDate,
  });

  return { activated: true, alreadyActive: false, plan: planKey, endDate };
}
