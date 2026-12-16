import type { VercelRequest, VercelResponse } from "@vercel/node";
import { randomUUID } from "node:crypto";
import {
  applyCors,
  marzErrorMessage,
  marzFetch,
  marzReference,
  marzTransactionId,
  normalizeUgandaPhone,
} from "./_marzpay";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const phone = normalizeUgandaPhone(body.phone);
    const amount = Number(body.amount);
    const plan = typeof body.plan === "string" ? body.plan.trim() : "";
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";

    if (!phone) {
      return res.status(400).json({ error: "Enter a valid Uganda phone number (e.g. +256XXXXXXXXX)." });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid payment amount." });
    }
    if (!plan || !userId) {
      return res.status(400).json({ error: "plan and userId are required." });
    }

    const reference = randomUUID();
    const { ok, status, data } = await marzFetch("collect-money", {
      method: "POST",
      body: JSON.stringify({
        amount: Math.round(amount),
        phone_number: phone,
        reference,
        country: "UG",
        method: "mobile_money",
        metadata: {
          plan,
          userId,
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

    return res.status(200).json({
      reference: returnedReference,
      transactionId,
      status: "pending",
    });
  } catch (error: any) {
    return res.status(500).json({
      error: error?.message || "Failed to initiate MarzPay payment.",
    });
  }
}
