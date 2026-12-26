import type { IncomingMessage, ServerResponse } from "http";
import { Readable } from "stream";

export const KAMPALA_ALLOWED_ORIGIN = "https://v.kampalastream.com";
export const KAMPALA_PROXY_PATH = "/api/kampala-proxy";

export const KAMPALA_UPSTREAM_HEADERS: Readonly<Record<string, string>> = {
  Referer: "https://kampalastream.com/",
  Origin: "https://kampalastream.com",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
};

const ALLOWED_MEDIA_EXT_RE = /\.(m3u8|ts|m4s|mp4|key)$/i;
const BLOCKED_STATIC_EXT_RE =
  /\.(html?|php|js|mjs|cjs|css|json|xml|svg|png|jpe?g|gif|webp|ico|txt|pdf|zip)$/i;
const SUB_PLAYLIST_PATH_RE =
  /(?:^|\/)(?:[^/]*playlist[^/]*|sub[-_]?playlist[^/]*|chunklist[^/]*|manifest[^/]*|master[^/]*|index[^/]*|variant[^/]*|hls\/.+|stream\/.+)$/i;
const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 25_000;

export interface ValidatedKampalaUrl {
  url: string;
  parsed: URL;
  isSegmentExt: boolean;
  isPlaylistUrl: boolean;
}

export function validateKampalaUrl(rawUrl: unknown): ValidatedKampalaUrl | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  if (/[\r\n\0\s]/.test(trimmed)) return null;
  if (!trimmed.startsWith(`${KAMPALA_ALLOWED_ORIGIN}/`)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "v.kampalastream.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }

  const pathname = parsed.pathname;
  if (!pathname || pathname === "/" || BLOCKED_STATIC_EXT_RE.test(pathname)) {
    return null;
  }

  const hasAllowedExt = ALLOWED_MEDIA_EXT_RE.test(pathname);
  const isSubPlaylist = !hasAllowedExt && SUB_PLAYLIST_PATH_RE.test(pathname);
  if (!hasAllowedExt && !isSubPlaylist) {
    return null;
  }

  const lowerPath = pathname.toLowerCase();
  const isSegmentExt = /\.(ts|m4s|mp4|key)$/i.test(lowerPath);
  const isPlaylistUrl = lowerPath.endsWith(".m3u8") || isSubPlaylist;

  return {
    url: parsed.toString(),
    parsed,
    isSegmentExt,
    isPlaylistUrl,
  };
}

export function applyKampalaCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function inferSegmentContentType(pathname: string): string {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (lower.endsWith(".ts")) return "video/mp2t";
  if (lower.endsWith(".m4s")) return "video/iso.segment";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".key")) return "application/octet-stream";
  return "application/octet-stream";
}

function proxifyKampalaUri(
  rawUri: string,
  playlistUrl: string,
  proxyPath: string
): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith(`${proxyPath}?url=`)) return trimmed;

  let resolved: string;
  try {
    resolved = new URL(trimmed, playlistUrl).toString();
  } catch {
    return trimmed;
  }

  // Only rewrite URLs inside https://v.kampalastream.com/ so the proxy cannot become an open relay.
  if (!resolved.startsWith(`${KAMPALA_ALLOWED_ORIGIN}/`)) {
    return resolved;
  }

  return `${proxyPath}?url=${encodeURIComponent(resolved)}`;
}

export function rewriteKampalaPlaylist(
  playlistBody: string,
  playlistUrl: string,
  proxyPath: string = KAMPALA_PROXY_PATH
): string {
  const eol = playlistBody.includes("\r\n") ? "\r\n" : "\n";
  const lines = playlistBody.split(/\r?\n/);

  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith("#")) {
        // Rewrite URI="..." inside #EXT-X-KEY, #EXT-X-MAP, and media/iframe sub-playlist tags.
        if (/\bURI="[^"]+"/i.test(trimmed)) {
          return trimmed.replace(
            /(\bURI=)"([^"]+)"/gi,
            (_match, prefix: string, uri: string) =>
              `${prefix}"${proxifyKampalaUri(uri, playlistUrl, proxyPath)}"`
          );
        }
        return line;
      }

      return proxifyKampalaUri(trimmed, playlistUrl, proxyPath);
    })
    .join(eol);
}

async function fetchUpstreamWithRedirects(
  startUrl: string,
  method: "GET" | "HEAD",
  extraHeaders: Record<string, string>,
  signal: AbortSignal
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = startUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const upstreamRes = await fetch(currentUrl, {
      method,
      headers: {
        ...KAMPALA_UPSTREAM_HEADERS,
        ...extraHeaders,
      },
      redirect: "manual",
      signal,
    });

    if ([301, 302, 303, 307, 308].includes(upstreamRes.status)) {
      const location = upstreamRes.headers.get("location");
      await upstreamRes.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        return { response: upstreamRes, finalUrl: currentUrl };
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error("Invalid upstream redirect location");
      }

      if (
        nextUrl.protocol !== "https:" ||
        nextUrl.hostname.toLowerCase() !== "v.kampalastream.com" ||
        nextUrl.username !== "" ||
        nextUrl.password !== "" ||
        nextUrl.port !== ""
      ) {
        throw new Error("Blocked redirect outside v.kampalastream.com");
      }

      currentUrl = nextUrl.toString();
      continue;
    }

    return { response: upstreamRes, finalUrl: currentUrl };
  }

  throw new Error("Too many upstream redirects");
}

function getQueryUrlParam(req: IncomingMessage, rawRequestUrl?: string): string {
  const maybeQuery = (req as { query?: Record<string, unknown> }).query;
  if (maybeQuery && typeof maybeQuery.url === "string") {
    return maybeQuery.url;
  }
  if (maybeQuery && Array.isArray(maybeQuery.url) && typeof maybeQuery.url[0] === "string") {
    return maybeQuery.url[0];
  }

  const target = rawRequestUrl ?? req.url ?? "";
  try {
    const parsed = new URL(target, "http://localhost");
    return parsed.searchParams.get("url") ?? "";
  } catch {
    return "";
  }
}

export async function handleKampalaProxyNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rawRequestUrl?: string,
  proxyPath: string = KAMPALA_PROXY_PATH
): Promise<void> {
  applyKampalaCors(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJsonError(res, 405, { error: "Method not allowed" });
    return;
  }

  const rawTarget = getQueryUrlParam(req, rawRequestUrl);
  const validated = validateKampalaUrl(rawTarget);
  if (!validated) {
    sendJsonError(res, 400, {
      error:
        "Invalid url parameter. Must start with https://v.kampalastream.com/ and point to .m3u8, .ts, .m4s, .mp4, .key, or a sub-playlist.",
    });
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const extraHeaders: Record<string, string> = {};
    if (typeof req.headers.range === "string" && req.headers.range.trim()) {
      extraHeaders.Range = req.headers.range.trim();
    }

    const { response: upstreamRes, finalUrl } = await fetchUpstreamWithRedirects(
      validated.url,
      req.method === "HEAD" ? "HEAD" : "GET",
      extraHeaders,
      controller.signal
    );

    if (!upstreamRes.ok) {
      const snippet = (await upstreamRes.text().catch(() => ""))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      console.error("[kampala-proxy] Upstream error", {
        status: upstreamRes.status,
        url: finalUrl,
      });
      sendJsonError(res, upstreamRes.status, {
        error: "Upstream request failed",
        status: upstreamRes.status,
        url: finalUrl,
        ...(snippet ? { detail: snippet } : {}),
      });
      return;
    }

    const upstreamCacheControl = upstreamRes.headers.get("cache-control");
    if (upstreamCacheControl) {
      res.setHeader("Cache-Control", upstreamCacheControl);
    } else {
      res.setHeader("Cache-Control", "no-store");
    }

    const upstreamContentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
    const finalPathname = (() => {
      try {
        return new URL(finalUrl).pathname.toLowerCase();
      } catch {
        return validated.parsed.pathname.toLowerCase();
      }
    })();

    const isExplicitM3u8 =
      validated.parsed.pathname.toLowerCase().endsWith(".m3u8") ||
      finalPathname.endsWith(".m3u8") ||
      upstreamContentType.includes("mpegurl");

    const isPossibleSubPlaylist =
      !validated.isSegmentExt &&
      validated.isPlaylistUrl &&
      (upstreamContentType === "" ||
        upstreamContentType.startsWith("text/") ||
        upstreamContentType.includes("application/octet-stream"));

    if ((isExplicitM3u8 || isPossibleSubPlaylist) && req.method === "GET") {
      const playlistText = await upstreamRes.text();
      if (isExplicitM3u8 || playlistText.trimStart().startsWith("#EXTM3U")) {
        const rewritten = rewriteKampalaPlaylist(playlistText, finalUrl, proxyPath);
        res.statusCode = upstreamRes.status;
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.end(rewritten);
        return;
      }

      res.statusCode = upstreamRes.status;
      res.setHeader(
        "Content-Type",
        upstreamRes.headers.get("content-type") || inferSegmentContentType(finalPathname)
      );
      res.end(playlistText);
      return;
    }

    res.statusCode = upstreamRes.status;
    res.setHeader(
      "Content-Type",
      upstreamRes.headers.get("content-type") || inferSegmentContentType(finalPathname)
    );
    for (const headerName of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
      const value = upstreamRes.headers.get(headerName);
      if (value) {
        res.setHeader(headerName, value);
      }
    }

    if (req.method === "HEAD" || !upstreamRes.body) {
      await upstreamRes.body?.cancel().catch(() => {});
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import("stream/web").ReadableStream);
    res.on("close", () => {
      if (!res.writableEnded) {
        nodeStream.destroy();
      }
    });
    nodeStream.on("error", () => {
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Upstream fetch failed";
    console.error("[kampala-proxy] Request failed", {
      url: validated.url,
      error: message,
    });
    if (!res.headersSent) {
      sendJsonError(res, 502, {
        error: "Upstream request failed",
        status: 502,
        url: validated.url,
        detail: message,
      });
    } else if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timeoutId);
  }
}
