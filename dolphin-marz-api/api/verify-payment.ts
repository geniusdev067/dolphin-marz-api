import type { VercelRequest, VercelResponse } from "@vercel/node";
import { applyCors, marzErrorMessage, marzFetch, marzStatus } from "./_marzpay";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const body = req.method === "POST"
      ? (typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {})
      : {};

    const reference = String(body.reference || req.query.reference || "").trim();
    const transactionId = String(body.transactionId || req.query.transactionId || "").trim();
    const lookupId = transactionId || reference;

    if (!lookupId) {
      return res.status(400).json({ error: "Payment reference is required." });
    }

    let result = await marzFetch(`transactions/${encodeURIComponent(lookupId)}`, {
      method: "GET",
    });

    if (!result.ok && transactionId && reference && transactionId !== reference) {
      result = await marzFetch(`transactions/${encodeURIComponent(reference)}`, {
        method: "GET",
      });
    }

    if (!result.ok) {
      return res.status(result.status >= 400 && result.status < 500 ? result.status : 502).json({
        status: "pending",
        error: marzErrorMessage(result.data),
      });
    }

    const status = marzStatus(result.data);
    return res.status(200).json({
      reference: reference || lookupId,
      status,
    });
  } catch (error: any) {
    return res.status(500).json({
      status: "pending",
      error: error?.message || "Unable to verify payment status.",
    });
  }
}
