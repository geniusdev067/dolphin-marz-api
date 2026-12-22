import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  marzAmount,
  marzCurrency,
  marzMetadata,
  marzPhone,
  marzReference,
  marzStatus,
  marzTransactionId,
  marzVerifyTransaction,
} from "./_marzpay";
import {
  activateVerifiedPayment,
  firestoreGetDoc,
  firestorePatchDoc,
  isServerFirestoreConfigured,
  safeSecretCompare,
} from "./_firebase";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const configuredSecret = (process.env.MARZ_WEBHOOK_SECRET || "").trim();
    if (configuredSecret) {
      const provided = String(
        req.query.secret || req.headers["x-webhook-secret"] || ""
      ).trim();
      if (!provided || !safeSecretCompare(provided, configuredSecret)) {
        return res.status(401).json({ error: "Unauthorized webhook request." });
      }
    }

    if (!isServerFirestoreConfigured()) {
      return res.status(503).json({ error: "Server Firestore credentials not configured." });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const reference = marzReference(body);
    const transactionId = marzTransactionId(body);

    if (!reference && !transactionId) {
      return res.status(400).json({ error: "Missing payment reference or transaction ID." });
    }

    const lookupId = transactionId || reference!;
    // Never trust webhook body status directly — always re-verify with MarzPay API.
    const result = await marzVerifyTransaction(lookupId, reference);

    if (!result.ok) {
      return res.status(502).json({ error: "Could not verify transaction with MarzPay." });
    }

    const verifiedRef = marzReference(result.data) || reference || lookupId;
    const status = marzStatus(result.data);
    const paymentDoc = await firestoreGetDoc("payments", verifiedRef, { requireAdmin: true });

    if (status === "successful") {
      const meta = marzMetadata(result.data);
      const activation = await activateVerifiedPayment({
        reference: verifiedRef,
        transactionId: marzTransactionId(result.data) || transactionId,
        paidAmount: marzAmount(result.data),
        currency: marzCurrency(result.data) || (typeof paymentDoc?.currency === "string" ? paymentDoc.currency : null),
        paymentMethod:
          (typeof paymentDoc?.payment_method === "string" ? paymentDoc.payment_method : null) ||
          (typeof meta.paymentMethod === "string" ? meta.paymentMethod : null),
        phone: marzPhone(result.data),
        paymentDoc,
        fallbackPlan: typeof meta.plan === "string" ? meta.plan : null,
        fallbackUserId: typeof meta.userId === "string" ? meta.userId : null,
        fallbackEmail: typeof meta.email === "string" ? meta.email : null,
      });

      return res.status(200).json({ ok: true, status: "successful", activated: activation.activated });
    }

    if (status === "failed" && paymentDoc) {
      await firestorePatchDoc("payments", verifiedRef, {
        status: "failed",
        updated_at: new Date().toISOString(),
      });
    }

    return res.status(200).json({ ok: true, status, activated: false });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Webhook processing failed." });
  }
}
