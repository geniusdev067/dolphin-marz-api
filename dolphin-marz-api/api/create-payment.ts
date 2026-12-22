import type { VercelRequest, VercelResponse } from "@vercel/node";
import { randomUUID } from "crypto";
import {
  applyCors,
  convertPlanAmount,
  isSafeReturnUrl,
  marzErrorMessage,
  marzFetch,
  marzRedirectUrl,
  marzReference,
  marzTransactionId,
  normalizePhoneForCountry,
  type MarzCurrency,
  type MarzPaymentMethod,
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
    const planKey = typeof body.plan === "string" ? body.plan.trim().toLowerCase() : "";
    const rawMethod = typeof body.method === "string" ? body.method.trim().toLowerCase() : "mobile_money";
    const method: MarzPaymentMethod = rawMethod === "card" ? "card" : "mobile_money";

    if (!planKey || planKey === "free") {
      return res.status(400).json({ error: "Select a valid paid subscription plan." });
    }

    // Derive authoritative plan price & duration from Firestore on the server (never trust client amount/days).
    const plan = await fetchPlanByKey(planKey);
    if (!plan || !plan.active || !Number.isFinite(plan.price) || plan.price <= 0) {
      return res.status(400).json({ error: "This subscription plan is unavailable right now." });
    }

    const reference = randomUUID();
    const publicApiBase = (process.env.PUBLIC_API_URL || "").trim().replace(/\/+$/, "");
    const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    const safeHost = /^[a-z0-9.-]+(:\d+)?$/i.test(rawHost) ? rawHost : "";
    const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim() === "http" ? "http" : "https";
    const apiBase = publicApiBase || (safeHost ? `${proto}://${safeHost}` : "");
    const webhookSecret = (process.env.MARZ_WEBHOOK_SECRET || "").trim();
    const webhookCallbackUrl = apiBase
      ? `${apiBase}/api/marzpay-webhook${webhookSecret ? `?secret=${encodeURIComponent(webhookSecret)}` : ""}`
      : undefined;

    const metadata = [
      { plan: plan.key },
      { userId: user.uid },
      ...(user.email ? [{ email: user.email, isPII: true }] : []),
      { durationDays: plan.durationDays },
      { paymentMethod: method },
    ];

    if (method === "card") {
      const requestedCurrency = typeof body.currency === "string" ? body.currency.trim().toUpperCase() : "USD";
      const targetCurrency: MarzCurrency = requestedCurrency === "UGX" ? "UGX" : "USD";
      const cardCountry = (process.env.MARZ_CARD_COUNTRY || "UG").trim().toUpperCase() === "KE" ? "KE" : "UG";
      const amounts = convertPlanAmount({
        basePrice: plan.price,
        fromCurrency: plan.currency,
        targetCurrency,
      });

      const safeReturnBase = isSafeReturnUrl(body.returnUrl, req);
      const returnParams = new URLSearchParams({
        ref: reference,
        method: "card",
        plan: plan.name,
        planKey: plan.key,
        amount: String(amounts.total),
        currency: amounts.currency,
        days: String(plan.durationDays),
      });
      const cardCallbackUrl = safeReturnBase
        ? `${safeReturnBase}?${returnParams.toString()}`
        : webhookCallbackUrl;

      const { ok, status, data } = await marzFetch("collect-money", {
        method: "POST",
        body: JSON.stringify({
          amount: amounts.total,
          method: "card",
          reference,
          country: cardCountry,
          currency: amounts.currency,
          description: `Dolphin Cinema - ${plan.name}`.slice(0, 255),
          ...(cardCallbackUrl ? { callback_url: cardCallbackUrl } : {}),
          metadata,
        }),
      });

      if (!ok) {
        return res.status(status >= 400 && status < 500 ? status : 502).json({
          error: marzErrorMessage(data),
        });
      }

      const redirectUrl = marzRedirectUrl(data);
      if (!redirectUrl) {
        return res.status(502).json({
          error: "MarzPay did not return a valid card checkout redirect URL. Please ensure card payments are enabled on your MarzPay account.",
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
          amount: amounts.total,
          currency: amounts.currency,
          country: cardCountry,
          payment_method: "card",
          duration_days: plan.durationDays,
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
        redirectUrl,
        method: "card",
        country: cardCountry,
        amount: amounts.total,
        currency: amounts.currency,
        durationDays: plan.durationDays,
        status: "pending",
      });
    }

    // Mobile Money flow (Uganda +256 / Kenya +254)
    const normalized = normalizePhoneForCountry(body.phone, body.country);
    if (!normalized) {
      return res.status(400).json({
        error: "Enter a valid Uganda (+256XXXXXXXXX) or Kenya (+254XXXXXXXXX) phone number.",
      });
    }

    const amounts = convertPlanAmount({
      basePrice: plan.price,
      fromCurrency: plan.currency,
      targetCurrency: normalized.currency,
    });

    const { ok, status, data } = await marzFetch("collect-money", {
      method: "POST",
      body: JSON.stringify({
        amount: amounts.total,
        phone_number: normalized.phone,
        reference,
        country: normalized.country,
        ...(normalized.country === "KE" ? { currency: "KES" } : {}),
        method: "mobile_money",
        description: `Dolphin Cinema - ${plan.name}`.slice(0, 255),
        ...(webhookCallbackUrl ? { callback_url: webhookCallbackUrl } : {}),
        metadata,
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
        amount: amounts.total,
        currency: amounts.currency,
        country: normalized.country,
        payment_method: "mobile_money",
        duration_days: plan.durationDays,
        phone: normalized.phone,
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
      method: "mobile_money",
      country: normalized.country,
      amount: amounts.total,
      currency: amounts.currency,
      durationDays: plan.durationDays,
      status: "pending",
    });
  } catch (error: any) {
    const msg = error?.message || "Failed to initiate MarzPay payment.";
    const status = /sign in|session expired|token|audience|issuer|signature/i.test(msg) ? 401 : 500;
    return res.status(status).json({ error: msg });
  }
}
