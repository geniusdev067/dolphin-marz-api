import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleKampalaProxyNodeRequest } from "./_kampala_proxy";

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  await handleKampalaProxyNodeRequest(req, res, req.url, "/api/kampala-proxy");
}
