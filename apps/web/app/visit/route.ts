import { isIP } from "node:net";
import { visitEvent, website } from "../visit-data";

const empty = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

// Bound optional upstream work per web process without retaining client addresses.
let inFlight = 0;
let remaining = 60;
let resetAt = 0;

export async function POST(request: Request) {
  const { headers } = request;
  if (process.env.WEBSITE_ANALYTICS !== "on" || headers.get("host") !== website ||
      headers.get("origin") !== "https://" + website) return empty(403);
  if (headers.get("dnt") === "1" || headers.get("sec-gpc") === "1") return empty(204);
  if (new URL(request.url).search || headers.has("content-encoding") || headers.get("content-type") !== "application/json") return empty(400);
  const bytes = Number(headers.get("content-length"));
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 256) return empty(413);

  // The web container is private. Caddy replaces X-Forwarded-For at the public edge.
  const ip = headers.get("x-forwarded-for");
  const agent = headers.get("user-agent");
  if (!ip || !isIP(ip) || ip.includes("%") || !agent || agent.length > 512) return empty(400);

  let event;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) !== bytes) return empty(400);
    event = visitEvent(JSON.parse(body));
  } catch {
    return empty(400);
  }
  if (!event) return empty(400);

  const now = Date.now();
  if (now >= resetAt) {
    resetAt = now + 1000;
    remaining = 60;
  }
  if (remaining === 0 || inFlight >= 12) return empty(429);
  remaining--;
  inFlight++;
  try {
    const result = await fetch("https://analytics.koodattu.dev/api/track", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": agent, "X-Real-IP": ip },
      body: JSON.stringify({ site_id: "1333d017b10a", hostname: website, ...event }),
      credentials: "omit", redirect: "error", cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(2400)])
    });
    await result.body?.cancel();
    return empty(result.ok ? 204 : 502);
  } catch {
    return empty(502);
  } finally {
    inFlight--;
  }
}
