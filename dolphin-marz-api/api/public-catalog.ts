import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getFirebaseProjectId } from "./_firebase";

const CACHE_TTL_MS = 120_000;
const STALE_TTL_MS = 24 * 60 * 60 * 1000;

interface CatalogPayload {
  movies: Record<string, any>[];
  homepage_sections: Record<string, any>[];
  app_settings: Record<string, any>[];
  synced_at: string;
}

let cachedCatalog: { payload: CatalogPayload; cachedAt: number } | null = null;
let inflightRefresh: Promise<CatalogPayload> | null = null;

function decodeValue(field: any): any {
  if (!field || typeof field !== "object") return null;
  if ("nullValue" in field) return null;
  if ("booleanValue" in field) return field.booleanValue;
  if ("integerValue" in field) return Number(field.integerValue);
  if ("doubleValue" in field) return Number(field.doubleValue);
  if ("stringValue" in field) return field.stringValue;
  if ("timestampValue" in field) return field.timestampValue;
  if ("arrayValue" in field) {
    return Array.isArray(field.arrayValue?.values)
      ? field.arrayValue.values.map(decodeValue)
      : [];
  }
  if ("mapValue" in field) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(field.mapValue?.fields || {})) {
      out[k] = decodeValue(v);
    }
    return out;
  }
  return null;
}

function decodeDoc(docJson: any): Record<string, any> | null {
  if (!docJson || !docJson.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    const val = decodeValue(v);
    if (val !== null && val !== undefined) {
      out[k] = val;
    }
  }
  const name = typeof docJson.name === "string" ? docJson.name : "";
  const id = name.split("/").pop() || "";
  return { ...out, id: out.id || id };
}

async function fetchCollectionFromFirestore(projectId: string, collectionName: string): Promise<Record<string, any>[]> {
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collectionName)}`;
  const docs: Record<string, any>[] = [];
  let pageToken = "";

  for (let page = 0; page < 40; page++) {
    const url = `${baseUrl}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as any)?.error?.message || `Firestore ${collectionName} failed (${res.status})`);
    }
    const json = (await res.json()) as { documents?: any[]; nextPageToken?: string };
    for (const rawDoc of json.documents || []) {
      const decoded = decodeDoc(rawDoc);
      if (decoded) docs.push(decoded);
    }
    pageToken = json.nextPageToken || "";
    if (!pageToken) break;
  }

  return docs;
}

async function refreshCatalog(): Promise<CatalogPayload> {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    const projectId = getFirebaseProjectId();
    const [movies, homepage_sections, app_settings] = await Promise.all([
      fetchCollectionFromFirestore(projectId, "movies"),
      fetchCollectionFromFirestore(projectId, "homepage_sections"),
      fetchCollectionFromFirestore(projectId, "app_settings"),
    ]);

    movies.sort((a, b) => {
      const aKey = String(a.created_at || a.updated_at || "");
      const bKey = String(b.created_at || b.updated_at || "");
      return bKey.localeCompare(aKey);
    });

    const payload: CatalogPayload = {
      movies,
      homepage_sections,
      app_settings,
      synced_at: new Date().toISOString(),
    };
    cachedCatalog = { payload, cachedAt: Date.now() };
    return payload;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const now = Date.now();
  if (cachedCatalog && now - cachedCatalog.cachedAt < CACHE_TTL_MS) {
    res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=3600");
    return res.status(200).json(cachedCatalog.payload);
  }

  try {
    const payload = await refreshCatalog();
    res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=3600");
    return res.status(200).json(payload);
  } catch (error: any) {
    if (cachedCatalog && now - cachedCatalog.cachedAt < STALE_TTL_MS) {
      res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=3600");
      return res.status(200).json({ ...cachedCatalog.payload, stale: true });
    }
    return res.status(503).json({
      error: error?.message || "Public catalog temporarily unavailable.",
    });
  }
}
