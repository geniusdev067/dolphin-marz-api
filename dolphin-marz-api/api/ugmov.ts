import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createHmac, timingSafeEqual } from "crypto";
import { Readable } from "stream";
import { applyCors } from "./_marzpay";
import { verifyFirebaseIdToken } from "./_firebase";

const UGMOV_ORIGIN = "https://movapi.ugbigbrands.com";
const UGMOV_BASE = `${UGMOV_ORIGIN}/stream`;
const SIGNED_URL_TTL_SEC = 4 * 60 * 60; // 4 hours per playback session

type UgmovKind = "hls" | "stream" | "download" | "dl";

function getUgmovKey(): string {
  return (process.env.UGMOV_API_KEY || "").trim();
}

function getSigningSecret(): string {
  return (
    (process.env.UGMOV_PROXY_SECRET || "").trim() ||
    createHmac("sha256", "dolphin-ugmov-signing-v1")
      .update(getUgmovKey())
      .digest("hex")
  );
}

function getSafeApiBase(req: VercelRequest): string {
  const configured = (process.env.PUBLIC_API_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  const safeHost = /^[a-z0-9.-]+(:\d+)?$/i.test(rawHost) ? rawHost : "";
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim() === "http" ? "http" : "https";
  return safeHost ? `${proto}://${safeHost}` : "";
}

function signGrant(id: string, exp: number, kind = ""): string {
  const payload = kind ? `${id}:${exp}:${kind}` : `${id}:${exp}`;
  return createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("hex")
    .slice(0, 32);
}

function verifyGrant(id: string, expStr: string, sig: string, kind = ""): boolean {
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  if (!/^[a-f0-9]{32}$/i.test(sig)) return false;
  const expected = signGrant(id, exp, kind);
  const a = Buffer.from(sig.toLowerCase());
  const b = Buffer.from(expected.toLowerCase());
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function buildProxyUrl(
  apiBase: string,
  id: string,
  exp: number,
  sig: string,
  options: { hls?: string | null; kind?: string; dl?: boolean } = {}
): string {
  const params = new URLSearchParams({
    id,
    exp: String(exp),
    sig,
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.hls ? { hls: options.hls } : {}),
    ...(options.dl ? { dl: "1" } : {}),
  });
  return `${apiBase}/api/ugmov?${params.toString()}`;
}

function rewritePlaylistUri(
  rawUri: string,
  apiBase: string,
  id: string,
  exp: number,
  sig: string,
  kind = ""
): string {
  try {
    const parsed = new URL(rawUri.trim(), `${UGMOV_BASE}/${encodeURIComponent(id)}`);
    if (parsed.hostname.toLowerCase() !== "movapi.ugbigbrands.com") {
      return rawUri.trim();
    }
    const hlsToken = parsed.searchParams.get("hls");
    if (hlsToken && /^[a-zA-Z0-9_-]{4,128}$/.test(hlsToken)) {
      return buildProxyUrl(apiBase, id, exp, sig, { hls: hlsToken, kind: kind || undefined });
    }
    return buildProxyUrl(apiBase, id, exp, sig, { kind: kind || undefined });
  } catch {
    return rawUri;
  }
}

function rewriteM3u8(body: string, apiBase: string, id: string, exp: number, sig: string, kind = ""): string {
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          return `URI="${rewritePlaylistUri(uri, apiBase, id, exp, sig, kind)}"`;
        });
      }
      if (/^https?:\/\//i.test(trimmed) || trimmed.includes("hls=")) {
        return rewritePlaylistUri(trimmed, apiBase, id, exp, sig, kind);
      }
      return line;
    })
    .join("\n");
}

function buildUpstreamCandidates(id: string, kind: string, hls: string, apiKey: string): string[] {
  const encodedId = encodeURIComponent(id);
  const paths: string[] = [];

  if (hls || kind === "hls") {
    paths.push(`/stream/${encodedId}`);
  } else if (kind === "dl") {
    paths.push(`/api/dl/${encodedId}`, `/download/${encodedId}`);
  } else if (kind === "download") {
    paths.push(`/download/${encodedId}`, `/api/dl/${encodedId}`, `/stream/${encodedId}`);
  } else {
    paths.push(`/stream/${encodedId}`, `/download/${encodedId}`, `/api/dl/${encodedId}`);
  }

  return paths.map((p) => {
    const u = new URL(`${UGMOV_ORIGIN}${p}`);
    if (hls) u.searchParams.set("hls", hls);
    u.searchParams.set("apikey", apiKey);
    return u.toString();
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  const apiKey = getUgmovKey();
  if (!apiKey) {
    return res.status(503).json({
      error: "UGMOV_API_KEY is not configured in Vercel environment variables.",
    });
  }

  // POST issues a short-lived signed URL ONLY for signed-in users (keeps UGMOV_API_KEY private).
  if (req.method === "POST") {
    try {
      await verifyFirebaseIdToken(req.headers.authorization);
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      const id = String(body.id || "").trim();
      if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) {
        return res.status(400).json({ error: "Invalid movie ID." });
      }
      const mode = body.mode === "download" ? "download" : "stream";
      const rawSource = String(body.source || "").trim();
      let kind: UgmovKind = "stream";
      if (rawSource === "hls" || id.startsWith("nt-")) {
        kind = "hls";
      } else if (rawSource === "dl") {
        kind = "dl";
      } else if (mode === "download") {
        kind = "download";
      }

      const apiBase = getSafeApiBase(req);
      if (!apiBase) {
        return res.status(500).json({ error: "Unable to determine API base URL." });
      }
      const exp = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SEC;
      const sig = signGrant(id, exp, kind);
      const streamUrl = buildProxyUrl(apiBase, id, exp, sig, {
        kind,
        dl: mode === "download",
      });
      return res.status(200).json({ stream_url: streamUrl, expires_at: exp });
    } catch (error: any) {
      const msg = error?.message || "Sign in required.";
      const status = /sign in|session expired|token|audience|issuer|signature/i.test(msg) ? 401 : 500;
      return res.status(status).json({ error: msg });
    }
  }

  // GET / HEAD serves signed HLS playlists and direct MP4/MKV streams (with Range support).
  if (req.method === "GET" || req.method === "HEAD") {
    try {
      const id = String(req.query.id || "").trim();
      const expStr = String(req.query.exp || "").trim();
      const sig = String(req.query.sig || "").trim();
      const kind = req.query.kind ? String(req.query.kind).trim() : "";
      const hls = req.query.hls ? String(req.query.hls).trim() : "";
      const isDownload = req.query.dl === "1";

      if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) {
        return res.status(400).json({ error: "Invalid movie ID." });
      }
      if (hls && !/^[a-zA-Z0-9_-]{4,128}$/.test(hls)) {
        return res.status(400).json({ error: "Invalid stream segment." });
      }
      if (!verifyGrant(id, expStr, sig, kind)) {
        return res.status(403).json({ error: "Stream session expired. Tap Retry to continue watching." });
      }

      const upstreamHeaders: Record<string, string> = {};
      if (typeof req.headers.range === "string" && req.headers.range.trim()) {
        upstreamHeaders.Range = req.headers.range.trim();
      }

      const candidates = buildUpstreamCandidates(id, kind, hls, apiKey);
      let upstreamRes: Response | null = null;

      for (const candidateUrl of candidates) {
        const resAttempt = await fetch(candidateUrl, {
          method: req.method === "HEAD" ? "HEAD" : "GET",
          headers: upstreamHeaders,
          redirect: "follow",
          signal: AbortSignal.timeout(25000),
        });
        const ct = (resAttempt.headers.get("content-type") || "").toLowerCase();
        const isInvalidBody = ct.includes("application/json") || ct.includes("text/html");
        if (resAttempt.ok && !isInvalidBody) {
          upstreamRes = resAttempt;
          break;
        }
        await resAttempt.body?.cancel().catch(() => {});
      }

      if (!upstreamRes) {
        return res.status(502).json({
          error: "Movie stream is unavailable right now.",
        });
      }

      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
      const isPlaylist =
        !isDownload &&
        (contentType.includes("mpegurl") ||
          contentType.includes("x-mpegurl") ||
          (Boolean(hls) && contentType.startsWith("text/")));

      if (isPlaylist && req.method === "GET") {
        const text = await upstreamRes.text();
        if (text.trimStart().startsWith("#EXTM3U")) {
          const apiBase = getSafeApiBase(req);
          const rewritten = rewriteM3u8(text, apiBase, id, Number(expStr), sig, kind);
          res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          return res.status(200).send(rewritten);
        }
        res.setHeader("Content-Type", contentType || "application/octet-stream");
        return res.status(200).send(text);
      }

      for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const val = upstreamRes.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (isDownload) {
        const existingDisp = upstreamRes.headers.get("content-disposition");
        res.setHeader("Content-Disposition", existingDisp || `attachment; filename="${id}.mp4"`);
      }
      res.setHeader("Cache-Control", "private, max-age=600");
      res.status(upstreamRes.status);

      if (req.method === "HEAD" || !upstreamRes.body) {
        return res.end();
      }

      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      req.on("close", () => nodeStream.destroy());
      nodeStream.on("error", () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      nodeStream.pipe(res);
      return;
    } catch (error: any) {
      return res.status(502).json({
        error: error?.message || "Failed to load movie stream.",
      });
    }
  }

  return res.status(405).json({ error: "Method not allowed." });
}
