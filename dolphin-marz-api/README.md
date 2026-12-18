# Dolphin Cinema MarzPay API (Vercel)

Serverless API for Dolphin Cinema mobile money payments via MarzPay, with CORS configured for `https://dolphincinema.online`.

## Files
- `api/create-payment.ts` — `POST /api/create-payment` (`{ phone, amount, plan, userId }`)
- `api/verify-payment.ts` — `POST` or `GET /api/verify-payment` (`{ reference, transactionId? }`)
- `api/_marzpay.ts` — Shared MarzPay HTTP & CORS helpers
- `vercel.json` — CORS headers for `https://dolphincinema.online`

## Deploy to Vercel
1. Create a new GitHub repository (e.g. `dolphin-marz-api`) and push the contents of this `dolphin-marz-api` folder to it.
2. Import that repository into [Vercel](https://vercel.com/new) with project name `dolphin-marz-api` (so its URL is `https://dolphin-marz-api.vercel.app`).
3. Add Environment Variables in Vercel **Project Settings → Environment Variables**:
   - `MARZ_API_KEY`: Your MarzPay key (or `publicKey:secretKey`)
   - `MARZ_API_SECRET`: Your MarzPay secret key (if separate from `MARZ_API_KEY`)
   - `ALLOWED_ORIGIN`: `https://dolphincinema.online`
4. Deploy!
