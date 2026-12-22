import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  applyCors,
  marzAmount,
  marzCurrency,
  marzErrorMessage,
  marzMetadata,
  marzPhone,
  marzReference,
  marzStatus,
  marzVerifyTransaction,
} from "./_marzpay";
import {
  activateVerifiedPayment,
  firestoreGetDoc,
  firestorePatchDoc,
  isServerFirestoreConfigured,
  verifyFirebaseIdToken,
} from "./_firebase";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const user = await verifyFirebaseIdToken(req.headers.authorization);
    const body =
      req.method === "POST"
        ? typeof req.body === "string"
          ? JSON.parse(req.body || "{}")
          : req.body || {}
        : {};

    const reference = String(body.reference || req.query.reference || "").trim();
    const transactionId = String(body.transactionId || req.query.transactionId || "").trim();
    const lookupId = transactionId || reference;

    if (!lookupId || !reference) {
      return res.status(400).json({ error: "Payment reference is required." });
    }

    if (!isServerFirestoreConfigured()) {
      return res.status(503).json({
        status: "pending",
        activated: false,
        serverSetupRequired: true,
        error: "Server payment verification needs FIREBASE_SERVICE_ACCOUNT_JSON configured in Vercel.",
      });
    }

    const paymentDoc = await firestoreGetDoc("payments", reference, { requireAdmin: true });
    if (paymentDoc && paymentDoc.user_id && String(paymentDoc.user_id) !== user.uid) {
      return res.status(403).json({ error: "You are not authorized to verify this payment." });
    }

    const effectiveLookup = String(paymentDoc?.marzpay_transaction_id || transactionId || reference).trim();
    const result = await marzVerifyTransaction(effectiveLookup, reference);

    if (!result.ok) {
      return res.status(result.status >= 400 && result.status < 500 ? result.status : 502).json({
        status: "pending",
        activated: false,
        error: marzErrorMessage(result.data),
      });
    }

    const status = marzStatus(result.data);
    const verifiedRef = marzReference(result.data) || reference;
    const effectivePaymentDoc =
      verifiedRef !== reference
        ? await firestoreGetDoc("payments", verifiedRef, { requireAdmin: true })
        : paymentDoc;

    if (effectivePaymentDoc && effectivePaymentDoc.user_id && String(effectivePaymentDoc.user_id) !== user.uid) {
      return res.status(403).json({ error: "You are not authorized to verify this payment." });
    }

    const meta = marzMetadata(result.data);
    const metaUserId = typeof meta.userId === "string" ? meta.userId.trim() : "";
    const resolvedCurrency = marzCurrency(result.data) || (typeof effectivePaymentDoc?.currency === "string" ? effectivePaymentDoc.currency : null);
    const resolvedMethod =
      (typeof effectivePaymentDoc?.payment_method === "string" ? effectivePaymentDoc.payment_method : null) ||
      (typeof meta.paymentMethod === "string" ? meta.paymentMethod : null);

    if (!effectivePaymentDoc) {
      if (!metaUserId || metaUserId !== user.uid) {
        return res.status(403).json({
          error: "This payment could not be matched to your account. Contact support with your payment reference.",
        });
      }
    }

    if (status === "successful") {
      const activation = await activateVerifiedPayment({
        reference: verifiedRef,
        transactionId: transactionId || String(effectivePaymentDoc?.marzpay_transaction_id || "") || null,
        paidAmount: marzAmount(result.data),
        currency: resolvedCurrency,
        paymentMethod: resolvedMethod,
        phone: marzPhone(result.data),
        paymentDoc: effectivePaymentDoc,
        fallbackPlan: typeof meta.plan === "string" ? meta.plan : null,
        fallbackUserId: metaUserId || String(effectivePaymentDoc?.user_id || ""),
        fallbackEmail: user.email || (typeof meta.email === "string" ? meta.email : null),
      });

      return res.status(200).json({
        reference: verifiedRef,
        status: "successful",
        activated: activation.activated,
        alreadyActive: activation.alreadyActive,
        plan: activation.plan,
        endDate: activation.endDate,
        currency: resolvedCurrency,
        paymentMethod: resolvedMethod,
      });
    }

    if (status === "failed" && effectivePaymentDoc) {
      await firestorePatchDoc("payments", verifiedRef, {
        status: "failed",
        updated_at: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      reference: verifiedRef,
      status,
      activated: false,
      currency: resolvedCurrency,
      paymentMethod: resolvedMethod,
    });
  } catch (error: any) {
    const msg = error?.message || "Unable to verify payment status.";
    const statusCode = /sign in|session expired|token|audience|issuer|signature/i.test(msg)
      ? 401
      : /different account|not authorized/i.test(msg)
        ? 403
        : 500;
    return res.status(statusCode).json({
      status: "pending",
      activated: false,
      error: msg,
    });
  }
}
