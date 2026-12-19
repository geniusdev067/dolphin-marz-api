import type { VercelRequest, VercelResponse } from "@vercel/node";
import { applyCors } from "./_marzpay";

const YOCINEMA_BASE = "https://api.yocinema.cc.cd/api/v1";

function yocinemaHeaders(): Record<string, string> {
  const apiKey = (process.env.UDC_YOCINEMA_API_KEY || "").trim();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    headers.Authorization = apiKey.startsWith("Bearer ") ? apiKey : `Bearer ${apiKey}`;
  }
  return headers;
}

function parseGenres(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((g) => String(g).trim()).filter(Boolean);
  if (typeof raw === "string") {
    return raw.split(",").map((g) => g.trim()).filter(Boolean);
  }
  return [];
}

function normalizeMovie(m: any, detail?: any) {
  const src = detail || m;
  const id = String(src?._id || src?.id || m?._id || m?.id || "").trim();
  const releaseStr = src?.releaseDate || m?.releaseDate;
  const parsedYear = releaseStr ? Number(String(releaseStr).slice(0, 4)) : new Date().getFullYear();
  const rawType = String(src?.type || m?.type || "movie").toLowerCase();
  const isSeries = rawType === "series" || rawType === "tv";
  const episodes = Array.isArray(detail?.episodes) ? detail.episodes : [];
  const fullSeasons = Array.isArray(detail?.fullSeasons) ? detail.fullSeasons : [];
  const seasonSet = new Set(
    episodes.map((e: any) => Number(e?.season)).filter((n: number) => Number.isFinite(n) && n > 0)
  );
  const seasonCount = isSeries ? (fullSeasons.length || seasonSet.size || null) : null;
  const episodeCount = isSeries ? (episodes.length || null) : null;
  const durationMin = Number(src?.duration || m?.duration || 0);

  return {
    yocinema_id: id,
    title: String(src?.title || m?.title || "").trim(),
    year: Number.isFinite(parsedYear) && parsedYear > 1900 ? parsedYear : new Date().getFullYear(),
    genre: parseGenres(src?.genre ?? m?.genre),
    rating: Number(Number(src?.imdbRating ?? m?.imdbRating ?? src?.rating ?? 0).toFixed(1)) || 0,
    quality: "HD",
    file_size: "",
    description: String(detail?.description || m?.description || "").trim(),
    poster_url: String(src?.cover || m?.cover || src?.poster || "").trim(),
    country: String(src?.country || m?.country || "Hollywood").trim() || "Hollywood",
    duration: durationMin > 0 ? `${durationMin} min` : "",
    trending: Number(detail?.trendingRank || 0) > 0,
    latest: true,
    top_rated: Number(src?.imdbRating ?? m?.imdbRating ?? 0) >= 7.5,
    stream_url: `yocinema://${id}`,
    download_links: [],
    vj_name: String(src?.vjName || m?.vjName || src?.vj_name || "").trim(),
    tmdb_id: null,
    vip_only: false,
    type: isSeries ? "series" : "movie",
    season_count: seasonCount,
    episode_count: episodeCount,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  const body =
    req.method === "POST"
      ? typeof req.body === "string"
        ? JSON.parse(req.body || "{}")
        : req.body || {}
      : {};

  const action = String(req.query.action || body.action || "sync").toLowerCase();
  const headers = yocinemaHeaders();

  try {
    if (action === "sync") {
      const page = Math.max(1, Number(req.query.page || body.page || 1));
      const limit = Math.min(25, Math.max(1, Number(req.query.limit || body.limit || 20)));

      const listRes = await fetch(`${YOCINEMA_BASE}/movies?page=${page}&limit=${limit}`, {
        headers,
        signal: AbortSignal.timeout(15000),
      });
      const listJson = await listRes.json().catch(() => null);
      if (!listRes.ok || !listJson?.success) {
        const errMsg = listJson?.data?.error || listJson?.message || "Failed to fetch catalog.";
        return res.status(listRes.status >= 400 ? listRes.status : 502).json({ error: errMsg });
      }

      const rawMovies: any[] = Array.isArray(listJson?.data?.movies) ? listJson.data.movies : [];
      const pagination = listJson?.data?.pagination || {};

      // Enrich each movie with full description and episode counts in parallel
      const movies = await Promise.all(
        rawMovies.map(async (m) => {
          const id = String(m?._id || m?.id || "").trim();
          if (!id) return normalizeMovie(m);
          try {
            const detailRes = await fetch(`${YOCINEMA_BASE}/movies/${encodeURIComponent(id)}`, {
              headers,
              signal: AbortSignal.timeout(8000),
            });
            const detailJson = await detailRes.json().catch(() => null);
            return normalizeMovie(m, detailJson?.success ? detailJson.data : undefined);
          } catch {
            return normalizeMovie(m);
          }
        })
      );

      return res.status(200).json({
        movies: movies.filter((m) => m.yocinema_id && m.title),
        page: Number(pagination.page || page),
        total: Number(pagination.total || movies.length),
        totalPages: Number(pagination.totalPages || 1),
      });
    }

    if (action === "episodes") {
      const id = String(req.query.id || body.id || "").trim();
      if (!id) return res.status(400).json({ error: "Movie ID is required." });

      const detailRes = await fetch(`${YOCINEMA_BASE}/movies/${encodeURIComponent(id)}`, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      const detailJson = await detailRes.json().catch(() => null);
      if (!detailRes.ok || !detailJson?.success) {
        return res.status(detailRes.status >= 400 ? detailRes.status : 502).json({
          error: detailJson?.data?.error || "Unable to load episodes.",
        });
      }

      const rawEpisodes: any[] = Array.isArray(detailJson?.data?.episodes) ? detailJson.data.episodes : [];
      const episodes = rawEpisodes.map((ep, idx) => ({
        season: Number(ep?.season || ep?.seasonNumber || 1),
        episode: Number(ep?.episode || ep?.episodeNumber || idx + 1),
        title: ep?.title ? String(ep.title) : undefined,
        duration: ep?.duration ? Number(ep.duration) : undefined,
      }));

      return res.status(200).json({ episodes });
    }

    if (action === "stream") {
      const apiKey = (process.env.UDC_YOCINEMA_API_KEY || "").trim();
      if (!apiKey) {
        return res.status(503).json({
          error: "UDC_YOCINEMA_API_KEY is not configured in Vercel environment variables.",
        });
      }

      const id = String(req.query.id || body.id || "").trim();
      if (!id) return res.status(400).json({ error: "Movie ID is required." });

      const season = req.query.season || body.season;
      const episode = req.query.episode || body.episode;
      const mode = String(req.query.mode || body.mode || "stream").toLowerCase();

      const streamUrl = new URL(`${YOCINEMA_BASE}/movies/${encodeURIComponent(id)}/stream`);
      if (season) streamUrl.searchParams.set("season", String(season));
      if (episode) streamUrl.searchParams.set("episode", String(episode));
      if (mode === "download") streamUrl.searchParams.set("type", "translated");

      let streamRes: Response | null = null;
      let streamJson: any = null;
      let lastFetchErr: any = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          streamRes = await fetch(streamUrl.toString(), {
            headers,
            signal: AbortSignal.timeout(25000),
          });
          streamJson = await streamRes.json().catch(() => null);
          if (streamRes.ok || ![502, 503, 504].includes(streamRes.status) || attempt === 1) {
            break;
          }
        } catch (err) {
          lastFetchErr = err;
          if (attempt === 1) throw err;
        }
      }

      if (!streamRes) {
        throw lastFetchErr || new Error("Unable to reach video provider.");
      }

      if (!streamRes.ok || !streamJson?.success) {
        return res.status(streamRes.status >= 400 ? streamRes.status : 502).json({
          error: streamJson?.data?.error || streamJson?.message || "Unable to authorize video stream.",
        });
      }

      const data = streamJson.data || {};
      const sourceUrls = Array.isArray(data.sources)
        ? data.sources.map((s: any) => (typeof s === "string" ? s : s?.url || s?.file || ""))
        : [];
      const mirrorUrls = Array.isArray(data.mirrors)
        ? data.mirrors.map((m: any) => (typeof m === "string" ? m : m?.url || ""))
        : [];
      const candidates = [
        data.streamUrl,
        data.stream_url,
        data.hlsUrl,
        data.hls_url,
        data.playUrl,
        data.url,
        data.downloadUrl,
        data.download_url,
        ...sourceUrls,
        ...mirrorUrls,
      ]
        .filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
        .map((u) => u.trim());
      const uniqueUrls = Array.from(new Set(candidates));

      const resolvedStream =
        mode === "download"
          ? data.downloadUrl || data.download_url || uniqueUrls[0]
          : data.streamUrl || data.stream_url || data.hlsUrl || data.playUrl || data.url || uniqueUrls[0];
      const resolvedDownload =
        data.downloadUrl || data.download_url || resolvedStream;
      const fallbackUrls = uniqueUrls.filter((u) => u !== resolvedStream);

      return res.status(200).json({
        stream_url: resolvedStream || null,
        download_url: resolvedDownload || null,
        fallback_urls: fallbackUrls,
      });
    }

    return res.status(400).json({ error: "Unsupported action." });
  } catch (error: any) {
    return res.status(502).json({
      error: error?.message || "Catalog request failed.",
    });
  }
}
