import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createHmac, timingSafeEqual } from "crypto";
import { Readable } from "stream";
import { applyCors } from "./_marzpay";
import { verifyFirebaseIdToken, firestoreGetDoc } from "./_firebase";

const DEFAULT_UGMOV_ORIGIN = "https://movapi.ugbigbrands.com";
const ALLOWED_UGMOV_HOST = "movapi.ugbigbrands.com";
const ADMIN_UID = "jmGDMbBgH8bvYTUUWucGbm3iMWU2";
const SIGNED_URL_TTL_SEC = 4 * 60 * 60; // 4 hours per playback session
const ALLOWED_FEEDS = new Set(["dashboard", "non_translated_new", "non_translated", "search"]);
const SXE_RE = /^(.*?)[\s._:—-]+S(\d{1,2})E(\d{1,3})$/i;

type UgmovKind = "hls" | "stream" | "download" | "dl";

function getUgmovOrigin(): string {
  const configured = (process.env.UGMOV_API_URL || "").trim().replace(/\/+$/, "");
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === ALLOWED_UGMOV_HOST) {
        return parsed.origin;
      }
    } catch {
      // fall through to default allowlisted origin
    }
  }
  return DEFAULT_UGMOV_ORIGIN;
}

const UGMOV_ORIGIN = getUgmovOrigin();
const UGMOV_BASE = `${UGMOV_ORIGIN}/stream`;

function getUgmovKey(): string {
  let raw = (process.env.UGMOV_API_KEY || "").trim();
  raw = raw.replace(/^UGMOV_API_KEY\s*=\s*/i, "").trim();
  raw = raw.replace(/^Bearer\s+/i, "").trim();
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  return raw.replace(/[\r\n]+/g, "").trim();
}

function isPlaceholderUgmovKey(key: string): boolean {
  return /^(your[_-]?api[_-]?key|paste[_-]?key[_-]?here|replace[_-]?me|changeme|example)$/i.test(key);
}

function sanitizeUpstreamText(text: string, apiKey: string): string {
  let safe = String(text || "").trim();
  if (apiKey && safe.includes(apiKey)) {
    safe = safe.split(apiKey).join("[redacted]");
  }
  return safe.replace(/\s+/g, " ").slice(0, 180);
}

async function readUpstreamErrorInfo(
  upstreamRes: Response,
  apiKey: string
): Promise<{ status: number; code: string; message: string; isHtml: boolean }> {
  const status = upstreamRes.status;
  const ct = (upstreamRes.headers.get("content-type") || "").toLowerCase();
  const rawText = await upstreamRes.text().catch(() => "");

  if (ct.includes("application/json") || rawText.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText);
      const code = sanitizeUpstreamText(String(parsed?.code || ""), apiKey);
      const message = sanitizeUpstreamText(
        String(parsed?.error || parsed?.message || ""),
        apiKey
      );
      return { status, code, message, isHtml: false };
    } catch {
      // fall through to non-JSON handling
    }
  }

  const isHtml = ct.includes("text/html") || /<!doctype|<html/i.test(rawText);
  return {
    status,
    code: isHtml && status === 403 ? "SECURITY_SHIELD" : "",
    message: isHtml
      ? "UG Mov Security Shield blocked the request."
      : sanitizeUpstreamText(rawText, apiKey),
    isHtml,
  };
}

async function isAdminCaller(uid: string): Promise<boolean> {
  if (uid === ADMIN_UID) return true;
  try {
    const profile = await firestoreGetDoc("profiles", uid);
    return Boolean(profile && profile.role === "admin");
  } catch {
    return false;
  }
}

interface CleanCatalogItem {
  id: string;
  stream_id: string;
  title: string;
  vj: string;
  hls: boolean;
  dl: boolean;
  size: string;
  type: "movie" | "series";
}

function collectRawEntries(payload: any): any[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== "object") return [];

  const buckets: any[] = [];
  const directKeys = ["data", "movies", "results", "items", "latest", "trending", "featured", "new", "recent", "translated", "non_translated"];
  for (const key of directKeys) {
    const val = payload[key];
    if (Array.isArray(val)) {
      buckets.push(...val);
    } else if (val && typeof val === "object") {
      buckets.push(...collectRawEntries(val));
    }
  }
  if (buckets.length === 0) {
    for (const val of Object.values(payload)) {
      if (Array.isArray(val)) buckets.push(...val);
    }
  }
  return buckets;
}

function normalizeUpstreamMovie(raw: any, feed: string): CleanCatalogItem | null {
  if (!raw || typeof raw !== "object") return null;
  const rawId = String(raw.stream_id || raw.movie_id || raw.id || "").trim();
  const cleanId = rawId.replace(/^ugmov-/i, "").trim();
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(cleanId)) return null;

  const title = String(raw.title || raw.name || "").trim().slice(0, 200);
  if (!title) return null;

  const vj = String(raw.vj || raw.vj_name || raw.vjName || raw.translator || "").trim().slice(0, 80);
  const isNonTranslated =
    feed === "non_translated" || feed === "non_translated_new" || cleanId.startsWith("nt-");
  const hls = Boolean(raw.hls || raw.is_hls || isNonTranslated);
  const dl = Boolean(raw.dl || raw.download_only);
  const size = String(raw.size || raw.file_size || "").trim().slice(0, 40);
  const rawType = String(raw.type || raw.media_type || "").toLowerCase();
  const type: "movie" | "series" =
    rawType === "series" || rawType === "tv" || SXE_RE.test(title) ? "series" : "movie";

  // Intentionally omit any upstream poster/backdrop/TMDB links so the website uses its own TMDB lookup.
  return { id: cleanId, stream_id: cleanId, title, vj, hls, dl, size, type };
}

function buildCatalogCandidates(origin: string, feed: string, query: string, page: number, apiKey: string): string[] {
  const paths: string[] = [];
  if (feed === "search") {
    paths.push(`/search?q=${encodeURIComponent(query)}`);
  } else if (feed === "non_translated_new") {
    paths.push("/api/non-translated/new", `/api/non-translated?page=${page}`);
  } else if (feed === "non_translated") {
    paths.push(`/api/non-translated?page=${page}`, "/api/non-translated");
  } else {
    paths.push("/dashboard", `/api/movies?page=${page}`, "/api/latest");
  }

  return paths.map((p) => {
    const u = new URL(`${origin}${p}`);
    u.searchParams.set("apikey", apiKey);
    return u.toString();
  });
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
  if (!apiKey || isPlaceholderUgmovKey(apiKey)) {
    return res.status(503).json({
      error: apiKey
        ? "UGMOV_API_KEY in Vercel is still set to a placeholder value. Replace it with your real key from ugbigbrands.com and redeploy."
        : "UGMOV_API_KEY is not configured in Vercel environment variables.",
    });
  }

  // POST handles: (1) admin catalog/search import, and (2) signed playback URL grants for signed-in users.
  if (req.method === "POST") {
    try {
      const user = await verifyFirebaseIdToken(req.headers.authorization);
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};

      if (body.action === "catalog") {
        const isAdmin = await isAdminCaller(user.uid);
        if (!isAdmin) {
          return res.status(403).json({ error: "Admin access required." });
        }

        const feed = String(body.feed || "dashboard").trim();
        if (!ALLOWED_FEEDS.has(feed)) {
          return res.status(400).json({ error: "Invalid feed option." });
        }

        const query = String(body.query || "").trim().slice(0, 100);
        if (feed === "search" && query.length < 2) {
          return res.status(400).json({ error: "Enter at least 2 characters to search." });
        }

        const rawPage = Number(body.page || 1);
        const page = Number.isFinite(rawPage) ? Math.max(1, Math.min(50, Math.floor(rawPage))) : 1;

        const candidates = buildCatalogCandidates(UGMOV_ORIGIN, feed, query, page, apiKey);
        let payload: any = null;
        let authError: { status: number; code: string; message: string; isHtml: boolean } | null = null;
        let lastError: { status: number; code: string; message: string; isHtml: boolean } | null = null;

        for (const candidateUrl of candidates) {
          const upstreamRes = await fetch(candidateUrl, {
            method: "GET",
            headers: {
              Accept: "application/json",
              "x-api-key": apiKey,
              "User-Agent": "DolphinCinema-Server/1.0",
            },
            signal: AbortSignal.timeout(20000),
          });
          if (!upstreamRes.ok) {
            const errInfo = await readUpstreamErrorInfo(upstreamRes, apiKey);
            lastError = errInfo;
            if (errInfo.status === 401 || errInfo.code === "INVALID_API_KEY") {
              authError = errInfo;
              break;
            }
            if (errInfo.status === 403 && !authError) {
              authError = errInfo;
            }
            continue;
          }
          const ct = (upstreamRes.headers.get("content-type") || "").toLowerCase();
          if (!ct.includes("application/json")) {
            lastError = await readUpstreamErrorInfo(upstreamRes, apiKey);
            continue;
          }
          const parsed = await upstreamRes.json().catch(() => null);
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            (parsed.error || parsed.code) &&
            collectRawEntries(parsed).length === 0
          ) {
            const errInfo = {
              status: upstreamRes.status,
              code: sanitizeUpstreamText(String(parsed.code || ""), apiKey),
              message: sanitizeUpstreamText(String(parsed.error || parsed.message || ""), apiKey),
              isHtml: false,
            };
            lastError = errInfo;
            if (errInfo.code === "INVALID_API_KEY") {
              authError = errInfo;
              break;
            }
            continue;
          }
          if (parsed) {
            payload = parsed;
            break;
          }
        }

        if (!payload) {
          const detail = authError || lastError;
          if (authError) {
            const codePart = authError.code ? ` (${authError.code})` : "";
            const msgPart = authError.message ? `: ${authError.message}` : "";
            return res.status(502).json({
              error: `movapi.ugbigbrands.com returned HTTP ${authError.status}${codePart}${msgPart} Verify UGMOV_API_KEY in Vercel is active for movapi.ugbigbrands.com (no quotes or extra spaces), then redeploy.`,
              upstream_status: authError.status,
              upstream_code: authError.code || undefined,
            });
          }
          return res.status(502).json({
            error: detail
              ? `Could not fetch movies from UG Mov API (HTTP ${detail.status}${detail.code ? ` ${detail.code}` : ""}${detail.message ? `: ${detail.message}` : ""}).`
              : "Could not fetch movies from UG Mov API right now.",
            upstream_status: detail?.status || undefined,
            upstream_code: detail?.code || undefined,
          });
        }

        const seen = new Set<string>();
        const items: CleanCatalogItem[] = [];
        for (const raw of collectRawEntries(payload)) {
          const normalized = normalizeUpstreamMovie(raw, feed);
          if (!normalized || seen.has(normalized.id)) continue;
          seen.add(normalized.id);
          items.push(normalized);
          if (items.length >= 150) break;
        }

        return res.status(200).json({ feed, items });
      }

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

      const upstreamHeaders: Record<string, string> = {
        "x-api-key": apiKey,
        "User-Agent": "DolphinCinema-Server/1.0",
      };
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
