import type { VercelRequest, VercelResponse } from "@vercel/node";
import { randomUUID } from "crypto";
import {
  applyCors,
  marzErrorMessage,
  marzFetch,
  marzReference,
  marzTransactionId,
  normalizeUgandaPhone,
} from "./_marzpay";
import {
  fetchPlanByKey,
  firestorePatchDoc,
  isServerFirestoreConfigured,
  verifyFirebaseIdToken,
} from "./_firebase";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const user = await verifyFirebaseIdToken(req.headers.authorization);
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const phone = normalizeUgandaPhone(body.phone);
    const planKey = typeof body.plan === "string" ? body.plan.trim().toLowerCase() : "";

    if (!phone) {
      return res.status(400).json({ error: "Enter a valid Uganda phone number (e.g. +256XXXXXXXXX)." });
    }
    if (!planKey || planKey === "free") {
      return res.status(400).json({ error: "Select a valid paid subscription plan." });
    }

    // Derive authoritative plan price & duration from Firestore on the server (never trust client amount/days).
    const plan = await fetchPlanByKey(planKey);
    if (!plan || !plan.active || !Number.isFinite(plan.price) || plan.price <= 0) {
      return res.status(400).json({ error: "This subscription plan is unavailable right now." });
    }

    const totalAmount = Math.round(plan.price * 1.18);
    const reference = randomUUID();

    const publicApiBase = (process.env.PUBLIC_API_URL || "").trim().replace(/\/+$/, "");
    const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    const safeHost = /^[a-z0-9.-]+(:\d+)?$/i.test(rawHost) ? rawHost : "";
    const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim() === "http" ? "http" : "https";
    const apiBase = publicApiBase || (safeHost ? `${proto}://${safeHost}` : "");
    const webhookSecret = (process.env.MARZ_WEBHOOK_SECRET || "").trim();
    const callbackUrl = apiBase
      ? `${apiBase}/api/marzpay-webhook${webhookSecret ? `?secret=${encodeURIComponent(webhookSecret)}` : ""}`
      : undefined;

    const { ok, status, data } = await marzFetch("collect-money", {
      method: "POST",
      body: JSON.stringify({
        amount: totalAmount,
        phone_number: phone,
        reference,
        country: "UG",
        method: "mobile_money",
        ...(callbackUrl ? { callback_url: callbackUrl } : {}),
        metadata: {
          plan: plan.key,
          userId: user.uid,
          email: user.email || "",
          durationDays: plan.durationDays,
        },
      }),
    });

    if (!ok) {
      return res.status(status >= 400 && status < 500 ? status : 502).json({
        error: marzErrorMessage(data),
      });
    }

    const transactionId = marzTransactionId(data);
    const returnedReference = marzReference(data) || reference;
    const now = new Date().toISOString();

    if (isServerFirestoreConfigured()) {
      await firestorePatchDoc("payments", returnedReference, {
        id: returnedReference,
        user_id: user.uid,
        ...(user.email ? { email: user.email } : {}),
        plan: plan.key,
        amount: totalAmount,
        duration_days: plan.durationDays,
        phone,
        reference: returnedReference,
        ...(transactionId ? { marzpay_transaction_id: transactionId } : {}),
        status: "pending",
        created_at: now,
        updated_at: now,
      });
    }

    return res.status(200).json({
      reference: returnedReference,
      transactionId,
      amount: totalAmount,
      currency: plan.currency,
      durationDays: plan.durationDays,
      status: "pending",
    });
  } catch (error: any) {
    const msg = error?.message || "Failed to initiate MarzPay payment.";
    const status = /sign in|session expired|token|audience|issuer|signature/i.test(msg) ? 401 : 500;
    return res.status(status).json({ error: msg });
  }
}
