import type { VercelRequest, VercelResponse } from "@vercel/node";
import { applyCors } from "./_marzpay";

const TMDB_GENRES: Record<number, string> = {
  28: "Action",
  12: "Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  14: "Fantasy",
  36: "History",
  27: "Horror",
  10402: "Music",
  9648: "Mystery",
  10749: "Romance",
  878: "Sci-Fi",
  10770: "TV Movie",
  53: "Thriller",
  10752: "War",
  37: "Western",
  10759: "Action & Adventure",
  10762: "Kids",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  const rawKey = (process.env.TMDB_API_KEY || "").trim();
  if (!rawKey) {
    return res.status(503).json({
      error: "TMDB_API_KEY is not configured in Vercel environment variables.",
    });
  }

  const body =
    req.method === "POST"
      ? typeof req.body === "string"
        ? JSON.parse(req.body || "{}")
        : req.body || {}
      : {};
  const query = String(req.query.query || body.query || "").trim();

  if (!query) {
    return res.status(400).json({ error: "Search query is required." });
  }

  try {
    const isBearer = rawKey.startsWith("Bearer ") || rawKey.split(".").length === 3;
    const url = new URL("https://api.themoviedb.org/3/search/multi");
    url.searchParams.set("query", query);
    url.searchParams.set("include_adult", "false");
    url.searchParams.set("language", "en-US");
    if (!isBearer) {
      url.searchParams.set("api_key", rawKey);
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (isBearer) {
      headers.Authorization = rawKey.startsWith("Bearer ") ? rawKey : `Bearer ${rawKey}`;
    }

    const response = await fetch(url.toString(), {
      headers,
      signal: AbortSignal.timeout(15000),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(response.status).json({
        error: data?.status_message || "TMDB search failed.",
      });
    }

    const results = (Array.isArray(data?.results) ? data.results : [])
      .filter((item: any) => item?.media_type === "movie" || item?.media_type === "tv")
      .slice(0, 12)
      .map((item: any) => {
        const isTv = item.media_type === "tv";
        const dateStr = isTv ? item.first_air_date : item.release_date;
        const parsedYear = dateStr ? Number(String(dateStr).slice(0, 4)) : new Date().getFullYear();
        const genreIds: number[] = Array.isArray(item.genre_ids) ? item.genre_ids : [];
        return {
          tmdb_id: Number(item.id),
          title: String(isTv ? item.name : item.title || "").trim(),
          year: Number.isFinite(parsedYear) && parsedYear > 1900 ? parsedYear : new Date().getFullYear(),
          description: String(item.overview || "").trim(),
          poster_url: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
          rating: item.vote_average ? Number(Number(item.vote_average).toFixed(1)) : 0,
          genre: genreIds.map((id) => TMDB_GENRES[id]).filter(Boolean),
          type: isTv ? "series" : "movie",
        };
      });

    return res.status(200).json({ results });
  } catch (error: any) {
    return res.status(502).json({
      error: error?.message || "Unable to reach TMDB right now.",
    });
  }
}
